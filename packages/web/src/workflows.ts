// The Workflows page: each project's workflows, read from the loaded definitions. It
// changes nothing. A project may name shared workflows (`workflows`) and hold custom
// ones of its own (`projectWorkflows`); definitions that have neither list the shared
// table's default and the workflows the project's labels pick.
import { byEitherName, type Definitions, type Project, type Workflow } from "@conveyor/kernel";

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

export interface WorkflowList {
  projects: { id: string; paused: boolean; workflows: WorkflowRow[] }[];
  loadErrors: string[];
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
  return { projects, loadErrors: [...defs.loadErrors] };
}
