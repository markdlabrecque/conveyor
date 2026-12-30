// The Workflows page: each project's workflows, read from the loaded definitions. It
// changes nothing. A project may name shared workflows (`workflows`) and hold custom
// ones of its own (`projectWorkflows`); definitions that have neither list the shared
// table's default and the workflows the project's labels pick.
import { byEitherName, END, moves, START, type Definitions, type Project, type Why, type Workflow } from "@conveyor/kernel";
import { layout } from "./layout.ts";

export interface WorkflowRow {
  slug: string;
  title: string;
  default: boolean;
  /** The ticket labels that pick it, in the project's order. */
  labels: string[];
  source: "shared" | "custom";
  /** The project names it, but no table holds it. */
  missing?: true;
}

export interface LineStop {
  id: string;
  who: "agent" | "person" | "machine";
  /** The repair a failure starts, and its most rounds. */
  back?: { step: string; max: number };
  /** A person is asked when the change touches a protected file the plan did not list. */
  asks?: true;
  /** A person's step that goes on by itself unless the plan lists protected files. */
  auto?: true;
  /** A capture step, and the baseline capture it compares with. */
  capture?: { compare?: string };
}

/** One workflow as a line of steps, with the projects that use it. */
export interface WorkflowLine {
  slug: string;
  title: string;
  source: "shared" | "custom";
  /** No table holds it: `stops` is empty. */
  missing?: true;
  projects: { id: string; paused: boolean; default: boolean; labels: string[] }[];
  stops: LineStop[];
  /** Every step and end on a grid, and every move between them; empty when missing or the definition has no flow. */
  chart: LineChart;
}

export interface ChartNode {
  id: string;
  who: "agent" | "person" | "machine" | "start" | "delivered" | "needs_person" | "end";
  col: number;
  row: number;
  /** The end state a stop spot ends the run as. */
  label?: string;
}
export interface ChartEdge {
  from: string; to: string; why: Why; back?: true; max?: number; arm?: { on: string; value?: string };
  /** Once the repair this move starts has used up its rounds, a person is needed. */
  person?: true;
}
export interface LineChart { nodes: ChartNode[]; edges: ChartEdge[] }

export interface WorkflowList {
  projects: { id: string; paused: boolean; workflows: WorkflowRow[] }[];
  /** One per distinct definition: by the number of projects that have it as default, then by slug. */
  lines: WorkflowLine[];
  loadErrors: string[];
}

/** Steps drawn as part of another stop, when that stop is in the same workflow. */
const FOLD: { [step: string]: string } = { clarify: "plan", refine: "plan", remerged: "update", writeChecks: "checks", rechecks: "checks", rebrowse: "browse" };

/** A workflow's main-line steps in order, each with who does it, where a failure sends it and whether it asks a person. */
export function lineStops(flow: Workflow): LineStop[] {
  // A partial definition with no flow has no line to draw.
  if (!Array.isArray(flow.flow)) return [];
  const { spots, moves: all } = moves(flow);
  const main = spots.filter((s) => s.step !== undefined && !s.aside).map((s) => s.step!);
  const into = (step: string) => (Object.hasOwn(FOLD, step) && main.includes(FOLD[step]!) ? FOLD[step]! : step);
  return main.filter((step) => into(step) === step).map((id): LineStop => {
    const here = (from: string) => main.includes(from) && into(from) === id;
    const step = flow.steps[id]!;
    const kind = step.kind;
    const back = all.find((m) => !m.back && here(m.from) && (m.max !== undefined || m.then === "needs_person"));
    return {
      id, who: kind === "human" ? "person" : kind === "agent" ? "agent" : "machine",
      ...(back && { back: { step: /^fix[A-Z]/.test(back.to) ? "fix" : back.to, max: back.max ?? 1 } }),
      ...(all.some((m) => m.why === "asks" && here(m.from)) && { asks: true as const }),
      ...(step.kind === "human" && step.auto === "unprotected" && { auto: true as const }),
      ...(step.kind === "capture" && { capture: step.compare === undefined ? {} : { compare: step.compare } }),
    };
  });
}

/** The full state machine: `layout()`'s grid one row down, with `start` above it and `delivered` under it. */
export function lineChart(flow: Workflow): LineChart {
  if (!Array.isArray(flow.flow)) return { nodes: [], edges: [] };
  const { spots, moves: all } = moves(flow);
  const kinds = new Map(spots.map((s) => [s.id, s]));
  const placed = layout(flow).nodes.map((n): ChartNode => {
    const spot = kinds.get(n.id)!;
    const kind = spot.step !== undefined ? flow.steps[spot.step]!.kind : undefined;
    const who = spot.stop ? (spot.stop === "needs_person" ? "needs_person" : "end") : kind === "human" ? "person" : kind === "agent" ? "agent" : "machine";
    return { id: n.id, who, col: n.col, row: n.row + 1, ...(spot.stop && { label: spot.stop }) };
  });
  const last = Math.max(0, ...placed.map((n) => n.row));
  const nodes: ChartNode[] = [{ id: "start", who: "start", col: 0, row: 0 }, ...placed, { id: "delivered", who: "delivered", col: 0, row: last + 1 }];
  const end = (id: string) => (id === START ? "start" : id === END ? "delivered" : id);
  const edges = all.map((m): ChartEdge => ({
    from: end(m.from), to: end(m.to), why: m.why,
    ...(m.back && { back: true as const }), ...(m.max !== undefined && { max: m.max }), ...(m.arm && { arm: m.arm }),
    ...(m.then === "needs_person" && { person: true as const }),
  }));
  return { nodes, edges };
}

/** Fields the multi-workflow definitions add; optional, so older definitions read the same. */
type Shared = Project & { workflows?: string[] };
type Tables = Definitions & { projectWorkflows?: { [project: string]: { [id: string]: Workflow } } };

const titleOf = (flow: Workflow, slug: string) => {
  const named = flow as Workflow & { title?: unknown; name?: unknown };
  return typeof named.title === "string" && named.title ? named.title : typeof named.name === "string" && named.name ? named.name : slug;
};

/** Each project's workflows, projects by id, the default first and the rest by slug. */
export function workflowList(defs: Definitions): WorkflowList {
  const tables = defs as Tables;
  const projects = Object.values(defs.projects).sort((a, b) => a.id.localeCompare(b.id)).map((p) => {
    const project = p as Shared;
    const custom = byEitherName(tables.projectWorkflows ?? {}, project.id) ?? {};
    const slugs = new Set([project.workflow, ...(project.workflows ?? []), ...Object.keys(custom), ...Object.values(project.labels ?? {})]);
    const workflows = [...slugs].map((slug): WorkflowRow => {
      const own = Object.hasOwn(custom, slug) ? custom[slug] : undefined;
      const flow = own ?? (Object.hasOwn(defs.workflows, slug) ? defs.workflows[slug] : undefined);
      return {
        slug, title: flow ? titleOf(flow, slug) : slug, default: slug === project.workflow,
        labels: Object.entries(project.labels ?? {}).filter(([, id]) => id === slug).map(([label]) => label),
        source: own ? "custom" : "shared",
        ...(flow ? {} : { missing: true as const }),
      };
    }).sort((a, b) => Number(b.default) - Number(a.default) || a.slug.localeCompare(b.slug));
    return { id: project.id, paused: project.paused === true, workflows };
  });
  const lines = new Map<string, WorkflowLine>();
  for (const p of projects) {
    for (const row of p.workflows) {
      const key = row.source === "custom" ? `${p.id}/${row.slug}` : row.slug;
      let line = lines.get(key);
      if (!line) {
        const custom = row.source === "custom" ? byEitherName(tables.projectWorkflows ?? {}, p.id) : undefined;
        const flow = custom ? custom[row.slug] : Object.hasOwn(defs.workflows, row.slug) ? defs.workflows[row.slug] : undefined;
        line = { slug: row.slug, title: row.title, source: row.source, ...(row.missing && { missing: true as const }), projects: [], stops: flow ? lineStops(flow) : [],
          chart: flow ? lineChart(flow) : { nodes: [], edges: [] } };
        lines.set(key, line);
      }
      line.projects.push({ id: p.id, paused: p.paused, default: row.default, labels: row.labels });
    }
  }
  const defaults = (line: WorkflowLine) => line.projects.filter((p) => p.default).length;
  return {
    projects,
    lines: [...lines.values()].sort((a, b) => defaults(b) - defaults(a) || a.slug.localeCompare(b.slug)),
    loadErrors: [...defs.loadErrors],
  };
}
