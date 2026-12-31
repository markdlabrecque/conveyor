import { canonical, durationMs } from "./canonical.ts";
import { bothNames, byEitherName } from "./names.ts";
import { isOptional, stepReferences, templatePaths } from "./refs.ts";
import { workflowOf, workflowsOf } from "./engine.ts";
import { MODES, RULES } from "./rules.ts";
import { LEGACY_PREFIXES, TICKET_PREFIX, ticketPrefixOf } from "./ticket-prefix.ts";
import { outputSchema, schemaError } from "./schema.ts";
import { PLAN_STEPS } from "./standing.ts";
import type { Definitions, FlowNode, Project, Schema, StepDef, Workflow } from "./types.ts";

/** A full model id names a version. `opus`, `sonnet` or `-latest` move under a run's feet. */
export const MODEL_ID = /^claude-(?:[a-z]+(?:-\d{1,2}){1,2}|\d(?:-\d)?-[a-z]+)(?:-\d{8})?$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const SERVICE = /^[a-z][a-z0-9-]{0,30}$/;
const SECOND_LOOK_GIVEN = ["inputs", "points", "diff", "checks", "pages"];
const KINDS = ["command", "gate", "agent", "mcp", "human", "deliver", "browser", "update", "preflight", "site", "site-update", "site-check", "site-verdict", "capture"];
/** Tools that start further agents, whose turns the step's limit would not count. */
const SUBAGENT_TOOLS = ["Agent", "Task", "Workflow"];
/** Names a prompt or an "in" list gives a meaning of its own, so no step may take them. */
const RESERVED = ["ticket", "diff", "inputs"];
const TICKET_FIELDS = ["id", "title", "body", "comments", "labels", "priority"];
/**
 * Steps Conveyor's code finds by id, so a project's copy may not rename them: `PLAN_STEPS` (standing.ts) for the
 * plan and the steps that revise it; `PLAN_STEP` (answer.ts), `PROTECT_STEPS` (trackers/src/intake.ts) and the gate tables
 * in web/src/now.ts for the human steps. The kernel cannot import trackers, so HUMAN_STEPS copies those; keep them in step.
 */
const HUMAN_STEPS = ["approve", "clarify", "protect", "protectCheck"];
/** Human steps that answer the plan, so the workflow needs a step "plan". */
const PLAN_GATES = ["approve", "clarify"];
const PLAN_REVISERS = PLAN_STEPS.filter((id) => id !== "plan");

/** The first step that opens the network to any public host, or null when none does. */
export function opensNetwork(flow: Workflow): string | null {
  return Object.entries(flow.steps ?? {}).find(([, s]) => ((s?.kind === "command" || s?.kind === "agent") && s.network === "open") || s?.kind === "site-update" || s?.kind === "site-check")?.[0] ?? null;
}

/** Why a workflow that is not a shared one may not open the network. */
export function openRefused(where: string, flow: Workflow): string {
  return `${where}: workflow "${flow.id}" opens the network in step "${opensNetwork(flow)}"; only a shared workflow in factory/workflows/ may`;
}

export function validate(definitions: Definitions): string[] {
  const errors = [...definitions.loadErrors];
  for (const flow of Object.values(definitions.workflows)) errors.push(...validateWorkflow(flow, definitions));
  // Everything that looks up by id takes either product name, so two entries that differ only by it would be read as one.
  for (const [what, table] of [["project", definitions.projects], ["environment", definitions.environments], ["workflow folder", definitions.projectWorkflows ?? {}]] as const) {
    for (const id of Object.keys(table)) {
      const other = bothNames(id)[1];
      if (other && id.startsWith("conveyor") && Object.hasOwn(table, other)) errors.push(`${what} "${id}" and ${what} "${other}" are one ${what} under the two product names; keep one`);
    }
  }
  for (const [folder, flows] of Object.entries(definitions.projectWorkflows ?? {})) {
    if (!byEitherName(definitions.projects, folder)) errors.push(`factory/workflows/${folder}/: names no project`);
    for (const flow of Object.values(flows)) {
      errors.push(...validateWorkflow(flow, definitions));
      if (opensNetwork(flow)) errors.push(openRefused(`factory/workflows/${folder}/`, flow));
      if (flow.vendor) errors.push(`factory/workflows/${folder}/: workflow "${flow.id}" delivers vendor updates; only a shared workflow in factory/workflows/ may`);
    }
  }

  for (const server of Object.values(definitions.mcp)) {
    const at = `MCP server "${server.name}"`;
    if (!server.command?.length === !server.url) errors.push(`${at}: needs either a command or a url`);
    if (!server.version) errors.push(`${at}: has no version pin`);
    if (!Array.isArray(server.tools)) errors.push(`${at}: has no list of allowed tools`);
  }
  for (const name of Object.keys(definitions.lock?.servers ?? {})) {
    if (!definitions.mcp[name]) errors.push(`factory/mcp.lock.json: server "${name}" is not in factory/mcp.ts; run convey mcp lock`);
  }
  const egress = (at: string, list: string[] | undefined) => {
    for (const entry of list ?? []) {
      if (!HOST.test(entry)) errors.push(`${at}: egress "${entry}" is not a host name or a preset`);
    }
  };
  for (const environment of Object.values(definitions.environments)) {
    const at = `environment "${environment.id}"`;
    if (!environment.image === !environment.dockerfile) errors.push(`${at}: needs an image or a dockerfile, and not both`);
    for (const service of environment.services ?? []) {
      if (!SERVICE.test(service.name ?? "") || !service.image) errors.push(`${at}: each service needs a name and an image`);
      if (service.memoryMb !== undefined && !(Number.isInteger(service.memoryMb) && service.memoryMb >= 6)) {
        errors.push(`${at}: service "${service.name}" memoryMb must be a whole number of MiB, 6 or more`);
      }
    }
    egress(at, environment.egress);
    for (const service of environment.services ?? []) {
      if (service.data !== undefined && !/^\/[\w.\-/]*$/.test(service.data)) errors.push(`${at}: service "${service.name}" has a data path that is not an absolute folder`);
      if (service.keep !== undefined && typeof service.keep !== "boolean") errors.push(`${at}: service "${service.name}" keep must be true or false`);
    }
  }

  for (const project of Object.values(definitions.projects)) {
    const at = `project "${project.id}"`;
    egress(at, project.egress);
    if (project.dependencies !== undefined && project.dependencies !== "fetch-only" && project.dependencies !== "stop") {
      errors.push(`${at}: dependencies is "fetch-only" or "stop"`);
    }
    if (!project.repo) errors.push(`${at}: has no repo`);
    if (project.ticketPrefix !== undefined && (typeof project.ticketPrefix !== "string" || !TICKET_PREFIX.test(project.ticketPrefix))) {
      errors.push(`${at}: ticketPrefix must be 2 to 5 capital letters, such as "FLT"`);
    }
    if (project.approvers !== undefined && (!Array.isArray(project.approvers) || project.approvers.some((a) => typeof a !== "string" || !LOGIN.test(a)))) {
      errors.push(`${at}: approvers must be a list of tracker logins`);
    }
    const page: unknown = project.pageApprovers;
    if (page !== undefined) {
      const listed = new Set((Array.isArray(project.approvers) ? project.approvers : []).map((a) => String(a).toLowerCase()));
      if (typeof page !== "object" || page === null || Array.isArray(page) || Object.values(page).some((a) => typeof a !== "string" || !listed.has(a.toLowerCase()))) {
        errors.push(`${at}: pageApprovers maps each Tailscale login to one of the approvers`);
      }
    }
    if (project.paused !== undefined && typeof project.paused !== "boolean") errors.push(`${at}: paused is true or false`);
    if (project.approval !== undefined && !["command", "thumbs-up", "plain-words"].includes(project.approval)) {
      errors.push(`${at}: approval is "command", "thumbs-up" or "plain-words"`);
    }
    errors.push(...validateTicketRepository(at, project.tracker));
    errors.push(...validateTracking(at, project.tracking));
    errors.push(...validateMerge(at, project.merge, project.branch));
    if (project.noPlanReviewLabel !== undefined && (typeof project.noPlanReviewLabel !== "string" || !/^[^,\s][^,]{0,49}$/.test(project.noPlanReviewLabel))) errors.push(`${at}: noPlanReviewLabel must be one label name`);
    if (project.protectedOk !== undefined && !["thumbs-up", "typed"].includes(project.protectedOk)) errors.push(`${at}: protectedOk is "thumbs-up" or "typed"`);
    errors.push(...validateRules(at, project.rules));
    errors.push(...validateBrowser(at, project.browser));
    errors.push(...validateSite(at, project.site));
    for (const problem of gateProblems(project.gates ?? [])) errors.push(`${at}: ${problem}`);
    if (!byEitherName(definitions.environments, project.environment)) errors.push(`${at}: environment "${project.environment}" does not exist`);
    const listed: unknown = project.workflows;
    if (listed !== undefined && (!Array.isArray(listed) || !listed.length || listed.some((w) => typeof w !== "string") || new Set(listed).size !== listed.length)) {
      errors.push(`${at}: workflows must be a list of workflow ids, not empty and without repeats`);
    }
    const offered = workflowsOf(project);
    if (Array.isArray(listed)) {
      if (!listed.includes(project.workflow)) errors.push(`${at}: workflow "${project.workflow}" is the default and must be in the project's workflows`);
      for (const [label, name] of Object.entries(project.labels ?? {})) {
        if (!listed.includes(name)) errors.push(`${at}: label "${label}" picks workflow "${name}", which is not in the project's workflows`);
      }
    }
    for (const name of offered) {
      const flow = workflowOf(definitions, project.id, name);
      if (!flow) errors.push(`${at}: workflow "${name}" does not exist`);
      else if (!project.gates?.length && Object.values(flow.steps).some((s) => s.kind === "gate" && !Array.isArray(s.gates))) {
        errors.push(`${at}: workflow "${name}" runs the project's gates and the project has none`);
      }
      if (flow && !project.site && Object.values(flow.steps).some((s) => s.kind === "preflight")) {
        errors.push(`${at}: workflow "${name}" has a preflight step and the project has no site settings`);
      }
      if (flow && !project.site && Object.values(flow.steps).some((s) => s.kind === "capture")) {
        errors.push(`${at}: workflow "${name}" has a capture step and the project has no site settings`);
      }
      for (const kind of ["site", "site-update", "site-check"] as const) {
        if (!flow || !Object.values(flow.steps).some((s) => s.kind === kind)) continue;
        if (!project.site) errors.push(`${at}: workflow "${name}" has a ${kind} step and the project has no site settings`);
        if (!byEitherName(definitions.environments, project.environment)?.site) errors.push(`${at}: workflow "${name}" has a ${kind} step and environment "${project.environment}" has no site settings`);
      }
    }
  }
  errors.push(...ticketPrefixProblems(Object.values(definitions.projects)));
  errors.push(...sharedTicketProblems(Object.values(definitions.projects)));
  return errors;
}

/** A GitLab project's path, `group/name` or deeper; the same shape as the trackers' PROJECT_PATH. */
const GITLAB_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;

/** A GitLab project may take its tickets from another repository, and assign them to a login. */
function validateTicketRepository(at: string, tracker: Project["tracker"]): string[] {
  const errors: string[] = [];
  const { kind, ticketRepository, assignee } = tracker ?? {};
  if (ticketRepository !== undefined) {
    if (kind !== "gitlab") errors.push(`${at}: tracker.ticketRepository is only for a GitLab tracker`);
    else if (typeof ticketRepository !== "string" || !GITLAB_PATH.test(ticketRepository)) errors.push(`${at}: tracker.ticketRepository must be a GitLab project path such as group/name`);
  }
  if (assignee !== undefined && (typeof assignee !== "string" || !LOGIN.test(assignee))) errors.push(`${at}: tracker.assignee must be a tracker login`);
  return errors;
}

/** Two projects taking tickets from the same repository may not change the same repository: a ticket could not tell them apart. */
function sharedTicketProblems(projects: Project[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const project of projects) {
    const { kind, ticketRepository, repository } = project.tracker ?? {};
    if (kind !== "gitlab" || typeof ticketRepository !== "string" || typeof repository !== "string") continue;
    const pair = `${ticketRepository.toLowerCase()} ${repository.toLowerCase()}`;
    const other = seen.get(pair);
    if (other) errors.push(`project "${project.id}": takes tickets from ${ticketRepository} for ${repository}, as project "${other}" does; a ticket could not tell them apart`);
    else seen.set(pair, project.id);
  }
  return errors;
}

/** Each project's ticket prefix, set or worked out, must be well formed, not a legacy GH/GL, and its own. */
function ticketPrefixProblems(projects: Project[]): string[] {
  const errors: string[] = [];
  const legacy = new Set(Object.values(LEGACY_PREFIXES));
  const taken = new Map<string, string>();
  for (const project of projects) {
    if (project.ticketPrefix !== undefined && (typeof project.ticketPrefix !== "string" || !TICKET_PREFIX.test(project.ticketPrefix))) continue;
    const prefix = ticketPrefixOf(project);
    const at = `project "${project.id}"`;
    if (!TICKET_PREFIX.test(prefix)) errors.push(`${at}: its ticket prefix "${prefix}" is not 2 to 5 capital letters; set ticketPrefix`);
    else if (legacy.has(prefix)) errors.push(`${at}: its ticket prefix "${prefix}" is kept for old GitHub and GitLab ids; set ticketPrefix`);
    else if (taken.has(prefix)) errors.push(`${at}: its ticket prefix "${prefix}" is also project "${taken.get(prefix)}"'s; set ticketPrefix on one of them`);
    else taken.set(prefix, project.id);
  }
  return errors;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A vendor delivery names its site-update step and its risk report, and each deliver step is given both. */
function validateVendor(flow: Workflow, error: (text: string) => void): void {
  const { result, risk } = (flow.vendor ?? {}) as Partial<NonNullable<Workflow["vendor"]>>;
  if (typeof result !== "string" || typeof risk !== "string") {
    error("vendor needs result and risk, each a step id");
    return;
  }
  if (flow.steps[result]?.kind !== "site-update") error(`vendor.result "${result}" is not a site-update step of the workflow`);
  if (!flow.steps[risk] || risk === result) error(`vendor.risk "${risk}" is not another step of the workflow`);
  if (flow.steps["plan"]) error("delivers vendor updates and has a step \"plan\", which nothing reads; the description comes from the update and the risk report");
  for (const [id, step] of Object.entries(flow.steps)) {
    if (step?.kind !== "deliver") continue;
    const given = (step.in ?? []).map((ref) => ref.replace(/\?$/, ""));
    for (const need of [result, risk]) if (!given.includes(need)) error(`step "${id}" delivers vendor updates and its "in" lacks "${need}"`);
  }
}

export function validateWorkflow(flow: Workflow, definitions: Definitions): string[] {
  const errors: string[] = [];
  const error = (text: string) => errors.push(`workflow "${flow.id}": ${text}`);
  if (!flow.id) error("has no id");
  else if (typeof flow.id !== "string" || !SLUG.test(flow.id)) error('id is not a slug: lower-case letters and digits, separated by single dashes, such as "fix-and-test"');
  if (flow.title !== undefined && (typeof flow.title !== "string" || !flow.title.trim())) error("title must be a non-empty text");
  if (!flow.steps || typeof flow.steps !== "object" || !Array.isArray(flow.flow)) {
    error("needs steps and a flow");
    return errors;
  }

  for (const [id, step] of Object.entries(flow.steps)) checkStep(id, step, definitions, error);
  for (const [id, step] of Object.entries(flow.steps)) {
    if (step?.revises === undefined) continue;
    const target = flow.steps[step.revises];
    if (!target || step.revises === id) error(`step "${id}" revises "${step.revises}", which is not another step of the workflow`);
    else if (step.kind === "browser" && target.kind === "browser") continue;
    else if (step.kind !== "agent" || target.kind !== "agent" || canonical(step.out ?? null) !== canonical(target.out ?? null)) {
      error(`step "${id}" revises "${step.revises}", and both must be agent steps with the same output schema, or both browser steps`);
    }
  }
  for (const [id, step] of Object.entries(flow.steps)) {
    if (step?.kind === "site-update" && step.repair !== undefined && flow.steps[step.repair]?.kind !== "agent") {
      error(`step "${id}" rechecks after "${step.repair}", which is not an agent step of the workflow`);
    }
  }
  for (const [id, step] of Object.entries(flow.steps)) {
    if (step?.kind !== "capture" || step.compare === undefined) continue;
    const target = flow.steps[step.compare];
    if (step.compare === id || target?.kind !== "capture" || target.compare !== undefined) {
      error(`step "${id}" compares with "${step.compare}", which is not a baseline capture step of the workflow`);
    }
  }
  for (const [id, step] of Object.entries(flow.steps)) {
    if (step?.kind === "human" && !HUMAN_STEPS.includes(id)) {
      error(`step "${id}" is a human step, and Conveyor finds those by id; name it "approve", "clarify", "protect" or "protectCheck" (no other human steps for now)`);
    }
    if (step?.revises === "plan" && !PLAN_REVISERS.includes(id)) {
      error(`step "${id}" revises "plan", and Conveyor finds such steps by id; name it ${PLAN_REVISERS.map((r) => `"${r}"`).join(" or ")}`);
    }
  }
  if (flow.vendor !== undefined) validateVendor(flow, error);
  for (const id of PLAN_GATES) {
    if (flow.steps[id] && !flow.steps["plan"]) error(`step "${id}" waits on a plan, and the workflow has no step "plan"; the planning step's id must be "plan"`);
  }

  const used = new Set<string>();
  const use = (id: string) => {
    if (!flow.steps[id]) error(`the flow names step "${id}", which is not defined`);
    if (used.has(id)) error(`step id "${id}" is used twice in the flow`);
    used.add(id);
  };
  const schemaOf = (id: string): Schema | null => {
    const step = flow.steps[id];
    return step && KINDS.includes(step.kind) ? outputSchema(step, definitions.lock) : null;
  };
  /** Checks one `step.field` reference against the steps that have surely run. Returns the field's schema. */
  const reference = (path: string, done: Set<string>, from: string): Schema | null => {
    const [source, ...fields] = path.split(".") as [string, ...string[]];
    if (source === "ticket") {
      if (fields.length && !TICKET_FIELDS.includes(fields[0]!)) error(`${from} reads "${path}", which a ticket does not have`);
      return null;
    }
    // The plan's protected files, found by code: a question may read them.
    if (source === "protected" && fields.join(".") === "files" && flow.steps[from.match(/step "([^"]+)"/)?.[1] ?? ""]?.kind === "human") return null;
    if (source === "browsing" && fields.join(".") === "text" && flow.steps[from.match(/step "([^"]+)"/)?.[1] ?? ""]?.kind === "human") return null;
    // The patch of the run so far, which only an agent or a delivery can be given.
    if (source === "diff" && !fields.length) {
      const kind = flow.steps[from.match(/step "([^"]+)"/)?.[1] ?? ""]?.kind;
      if (kind !== "agent" && kind !== "deliver") error(`${from} reads "diff", which only an agent or a deliver step is given`);
      return null;
    }
    if (!done.has(source)) {
      error(`${from} refers to step "${source}", which has not run on every path to it`);
      return null;
    }
    let schema = schemaOf(source);
    for (const field of fields) {
      const properties = schema?.properties as { [k: string]: Schema } | undefined;
      const next = properties && Object.hasOwn(properties, field) ? properties[field]! : null;
      if (!next) {
        error(`${from} reads "${path}", which step "${source}" does not declare`);
        return null;
      }
      schema = next;
    }
    return schema;
  };
  const enter = (id: string, done: Set<string>, again = false) => {
    if (!again) use(id);
    const step = flow.steps[id];
    if (!step) return;
    for (const path of stepReferences(step)) {
      if (isOptional(step, path) && flow.steps[path.split(".")[0]!]) continue;
      reference(path, done, `step "${id}"`);
    }
    if (step.kind !== "agent") return;
    // The prompt is a strict template: it reads the ticket and what the step is given, nothing else.
    for (const path of templatePaths(step.agent?.prompt?.text ?? "")) {
      // "inputs" is everything the step is given, as one value.
      if (path === "inputs") continue;
      const given = path === "ticket" || path.startsWith("ticket.") || (step.in ?? []).map((i) => i.replace(/\?$/, "")).some((i) => path === i || path.startsWith(`${i}.`));
      // An optional input's step may not have run: the prompt then reads null.
      if (given && isOptional(step, path) && flow.steps[path.split(".")[0]!]) continue;
      if (given) reference(path, done, `the prompt of step "${id}"`);
      else error(`the prompt of step "${id}" reads "{{${path}}}", which the step is not given`);
    }
  };

  /** Returns the steps surely run after these nodes, or null when every path through them stops the run. */
  const walk = (nodes: FlowNode[], before: Set<string>): Set<string> | null => {
    const done = new Set(before);
    let stopped = false;
    for (const node of nodes) {
      if (typeof node === "string") {
        enter(node, done);
        done.add(node);
      } else if ("stop" in node) {
        if (!["needs_person", "failed", "cancelled"].includes(node.stop)) error(`a run cannot stop as "${node.stop}"`);
        stopped = true;
      } else if ("settle" in node) {
        const { update, check, fix, review, until, max } = node.settle;
        if (!Number.isInteger(max) || max < 1) error(`the merge on "${update}" has no max`);
        enter(update, done);
        done.add(update);
        if (flow.steps[update] && flow.steps[update].kind !== "update") error(`"${update}" is not an update step`);
        const inside = new Set(done);
        for (const id of [check, fix, review]) {
          enter(id, inside);
          inside.add(id);
        }
        if (flow.steps[check] && flow.steps[check].kind !== "gate") error(`the merge on "${update}" checks with "${check}", which is not a gate`);
        if (!["eq", "ne", "empty", "notEmpty"].includes(until?.op)) error(`the merge on "${update}" has no condition for its review`);
        else reference(until.field, inside, `the merge on "${update}"`);
      } else if ("loop" in node) {
        const { step, onFail, max, until, asks, giveUp } = node.loop;
        if (!Number.isInteger(max) || max! < 1) error(`the loop on "${step}" has no max`);
        if (!Array.isArray(onFail) || !onFail.length) error(`the loop on "${step}" has nothing to run when it fails`);
        enter(step, done);
        done.add(step);
        const inside = new Set(done);
        for (const id of onFail ?? []) {
          // A person's step that has run before the loop may be asked again when it fails, such as a question re-asked.
          enter(id, inside, done.has(id) && flow.steps[id]?.kind === "human");
          inside.add(id);
        }
        for (const ask of asks ?? []) {
          const at = `the loop on "${step}"`;
          const gateStep = flow.steps[ask.gate];
          if (!gateStep || gateStep.kind !== "gate" || (ask.gate !== step && !onFail.includes(ask.gate))) error(`${at} asks about "${ask.gate}", which is not a gate it runs`);
          const asker = flow.steps[ask.step];
          if (asker?.kind !== "human") error(`${at} asks at "${ask.step}", which is not a human step`);
          else if (!asker.choices?.includes("approve")) error(`${at} asks at "${ask.step}", which cannot be approved`);
          if (!ask.when || !["eq", "ne", "empty", "notEmpty"].includes(ask.when.op) || !ask.when.field?.startsWith(`${ask.gate}.`)) {
            error(`${at} asks only on a result of "${ask.gate}"`);
          }
          enter(ask.step, inside);
          inside.add(ask.step);
        }
        if (until) {
          if (!["eq", "ne", "empty", "notEmpty"].includes(until.op)) error(`the loop on "${step}" has an unknown operator "${until.op}"`);
          if (until.field.startsWith("ticket.")) error(`the loop on "${step}" can only read a step's result`);
          reference(until.field, done, `the loop on "${step}"`);
        }
        if (giveUp) reference(giveUp.field, done, `the loop on "${step}"`);
      } else if ("branch" in node) {
        const { on, cases } = node.branch;
        // Routing reads step results only, so that replay needs nothing else.
        if (on === "ticket" || on.startsWith("ticket.")) error(`a branch can only read a step's result, not "${on}"`);
        const schema = reference(on, done, "a branch");
        const values = schema?.type === "boolean" ? ["true", "false"] : (schema?.enum as unknown[] | undefined)?.map(String);
        if (values) {
          for (const value of Object.keys(cases)) {
            if (!values.includes(value)) error(`the branch on "${on}" has a case "${value}" that the field cannot hold`);
          }
        }
        if (!node.branch.else) {
          if (!values) error(`the branch on "${on}" does not cover every value: the field is not a boolean or an enum, so it needs else`);
          else {
            const missing = values.filter((v) => !Object.hasOwn(cases, v));
            if (missing.length) error(`the branch on "${on}" does not cover ${missing.map((v) => `"${v}"`).join(", ")}`);
          }
        }
        const arms = [...Object.values(cases), ...(node.branch.else ? [node.branch.else] : [])].map((arm) => walk(arm, done));
        const open = arms.filter((a): a is Set<string> => a !== null);
        if (!open.length) stopped = true;
        else for (const id of open[0]!) if (open.every((a) => a.has(id))) done.add(id);
      } else {
        error(`unknown flow node ${JSON.stringify(node)}`);
      }
    }
    return stopped ? null : done;
  };
  walk(flow.flow, new Set());
  return errors;
}

/** A report is read from inside the working tree, by a path that cannot leave it. */
function gateProblems(gates: { name: string; report?: { format?: string; path?: string } }[]): string[] {
  const problems: string[] = [];
  for (const gate of gates) {
    if (gate.report === undefined) continue;
    const { format, path } = gate.report;
    if (format !== "junit") problems.push(`gate "${gate.name}" has a report format "${format}"; only "junit" is read`);
    if (typeof path !== "string" || !/^[\w@%+=:,.\-/]+$/.test(path) || path.startsWith("/") || path.split("/").includes("..")) {
      problems.push(`gate "${gate.name}" has a report path that is not a relative path inside the working tree`);
    }
  }
  return problems;
}

function checkStep(id: string, step: StepDef, definitions: Definitions, report: (text: string) => void): void {
  const error = (text: string) => report(`step "${id}" ${text}`);
  if (RESERVED.includes(id) || id.includes(".")) error(`cannot be named ${RESERVED.map((n) => `"${n}"`).join(", ")} or hold a dot`);
  if (!KINDS.includes(step?.kind)) return error(`has an unknown kind "${step?.kind}"`);
  if (durationMs(step.timeout) === null) error("has no timeout (such as 30s, 10m or 2h)");
  if (step.retries !== undefined && (!Number.isInteger(step.retries) || step.retries < 0 || step.retries > 5)) error("has a retries value that is not a count of 0 to 5");
  const { continues } = step as { continues?: unknown };
  if (continues !== undefined && step.kind !== "agent") error("has a continues value, which only an agent step may have");
  else if (continues !== undefined && (!Number.isInteger(continues) || (continues as number) < 0 || (continues as number) > 5)) error("has a continues value that is not a count of 0 to 5");
  if (step.backoff !== undefined && durationMs(step.backoff) === null) error("has a backoff that is not a duration");

  const server = (name: string) => {
    if (!definitions.mcp[name]) error(`names MCP server "${name}", which does not exist`);
  };
  if (step.kind === "command" && !step.run) error("has no command");
  const { network } = step as { network?: unknown };
  if (network !== undefined && step.kind !== "command" && step.kind !== "agent") error("has a network value, which only a command or agent step may have");
  else if (network !== undefined && network !== "open") error('has a network value that is not "open"');
  if (step.kind === "command" && templatePaths(step.run ?? "").some((p) => !p.startsWith("ticket."))) error("may name only the ticket in its command");
  if (step.kind === "gate" && Array.isArray(step.gates) && !step.gates.length) error("has no gate commands");
  if (step.kind === "gate" && Array.isArray(step.gates)) for (const problem of gateProblems(step.gates)) error(problem);
  if (step.kind === "human" && !step.choices?.length) error("has no choices");
  if (step.kind === "human" && step.auto !== undefined) {
    if (step.auto !== "unprotected") error('has an auto value other than "unprotected"');
    else if (!step.choices?.includes("approve")) error("can go on by itself only when it can be approved");
  }
  if (step.kind === "agent" && !step.agent) return error("has no agent");
  const agent = step.kind === "agent" ? step.agent : step.kind === "browser" ? step.judge : undefined;
  if (agent) {
    if (!MODEL_ID.test(agent.model ?? "")) error(`uses "${agent.model}", which is not a full model id`);
    if (agent.backend !== undefined && agent.backend !== "claude-code" && agent.backend !== "pi") error(`runs agent "${agent.name}" on backend "${agent.backend}", which is neither "claude-code" nor "pi"`);
    const { turns, minutes } = agent.limits ?? {};
    if (![turns, minutes].every((n) => typeof n === "number" && n > 0)) error(`runs agent "${agent.name}" without limits of turns and minutes`);
    if (typeof turns === "number" && !Number.isInteger(turns)) error(`runs agent "${agent.name}" with a turn limit that is not a whole number`);
    for (const tool of agent.tools ?? []) {
      if (SUBAGENT_TOOLS.includes(tool)) error(`runs agent "${agent.name}" with the tool "${tool}", whose turns the limit cannot count`);
      if (!/^[A-Za-z]+$/.test(tool)) error(`runs agent "${agent.name}" with "${tool}", which is not a built-in tool's name; MCP tools come from its "mcp" list`);
    }
    if (step.kind === "agent" && !step.out) error("has no output schema");
    // The second look's prompt reads the ticket and what the engine hands it, and nothing of the run besides.
    if (step.kind === "browser") {
      for (const path of templatePaths(agent.prompt?.text ?? "")) {
        if (!SECOND_LOOK_GIVEN.includes(path) && !path.startsWith("ticket.")) error(`runs agent "${agent.name}", whose prompt reads "{{${path}}}", which a second look is not given`);
      }
    }
    for (const name of agent.mcp ?? []) server(name);
  }
  if (step.kind === "agent" || step.kind === "mcp") {
    const problem = step.out ? schemaError(step.out) : null;
    if (problem) error(`has an invalid output schema: ${problem}`);
  }
  if (step.kind === "mcp") {
    server(step.server);
    if (!definitions.lock?.servers?.[step.server]?.tools?.[step.tool]) {
      error(`calls tool "${step.tool}" of "${step.server}", which is not in factory/mcp.lock.json`);
    } else if (definitions.mcp[step.server] && !definitions.mcp[step.server]!.tools?.includes(step.tool)) {
      error(`calls tool "${step.tool}", which "${step.server}" does not allow`);
    }
  }
}

const RULE_KEYS = ["modes", "protectedPaths", "maxFiles", "maxLines", "maxFileBytes"];

/** A project's rule settings: names and modes are a closed list, so a typo is an error, not an off switch. */
function validateRules(at: string, rules: unknown): string[] {
  if (rules === undefined) return [];
  const errors: string[] = [];
  const error = (text: string) => errors.push(`${at}: rules ${text}`);
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return [`${at}: rules must be an object`];
  const settings = rules as { [k: string]: unknown };
  for (const key of Object.keys(settings)) if (!RULE_KEYS.includes(key)) error(`has an unknown setting "${key}"`);
  const modes = settings.modes ?? {};
  if (typeof modes !== "object" || modes === null || Array.isArray(modes)) error("modes must be an object");
  else {
    for (const [name, mode] of Object.entries(modes)) {
      if (!(RULES as readonly string[]).includes(name)) error(`names "${name}", which is not a rule (${RULES.join(", ")})`);
      else if (!(MODES as readonly unknown[]).includes(mode)) error(`sets "${name}" to ${JSON.stringify(mode)}, which is not one of ${MODES.join(", ")}`);
    }
  }
  const paths = settings.protectedPaths;
  if (paths !== undefined && (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p))) error("protectedPaths must be a list of paths");
  for (const key of ["maxFiles", "maxLines", "maxFileBytes"]) {
    const n = settings[key];
    if (n !== undefined && (!Number.isInteger(n) || (n as number) < 1)) error(`${key} must be a whole number above zero`);
  }
  return errors;
}

const TYPE_WORD = /^[a-z]+$/;
const isLabels = (v: unknown): boolean => Array.isArray(v) && v.every((l) => typeof l === "string" && l.trim() !== "" && !l.includes(","));

function validateSite(at: string, site: unknown): string[] {
  if (site === undefined) return [];
  if (typeof site !== "object" || site === null || Array.isArray(site)) return [`${at}: site must be an object`];
  const s = site as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(s)) if (!["cms", "docroot", "tablePrefix", "snapshot"].includes(key)) errors.push(`${at}: site has no setting "${key}"`);
  if (s.cms !== "wordpress" && s.cms !== "drupal") errors.push(`${at}: site.cms is "wordpress" or "drupal"`);
  const docroot = s.docroot;
  if (typeof docroot !== "string" || !docroot || docroot.startsWith("/") || docroot.split("/").includes("..")) {
    errors.push(`${at}: site.docroot must be a folder inside the repository, such as "." or "web"`);
  }
  if (s.tablePrefix !== undefined && (typeof s.tablePrefix !== "string" || !/^[A-Za-z0-9_]{1,20}$/.test(s.tablePrefix)) && !(s.cms === "drupal" && s.tablePrefix === "")) {
    errors.push(`${at}: site.tablePrefix must be 1 to 20 letters, digits or underscores, such as "wp_"`);
  }
  if (s.snapshot !== undefined && (typeof s.snapshot !== "string" || !s.snapshot.startsWith("/"))) errors.push(`${at}: site.snapshot must be an absolute folder`);
  return errors;
}

function validateMerge(at: string, merge: unknown, branch: unknown): string[] {
  if (merge === undefined) return [];
  if (typeof merge !== "object" || merge === null || Array.isArray(merge)) return [`${at}: merge must be an object`];
  const m = merge as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(m)) if (!["enabled", "method"].includes(key)) errors.push(`${at}: merge has no setting "${key}"`);
  if (typeof m.enabled !== "boolean") errors.push(`${at}: merge.enabled must be true or false`);
  if (m.method !== undefined && !["squash", "merge"].includes(m.method as string)) errors.push(`${at}: merge.method is "squash" or "merge"`);
  if (m.enabled === true && (typeof branch !== "string" || !branch)) errors.push(`${at}: merge needs branch, the only branch Conveyor merges into`);
  else if (m.enabled === true && branch === "main") errors.push(`${at}: merge never goes into main; set branch to another, such as develop`);
  return errors;
}

function validateTracking(at: string, tracking: unknown): string[] {
  if (tracking === undefined) return [];
  const t = tracking as Record<string, any>;
  if (typeof tracking !== "object" || tracking === null || Array.isArray(tracking)) return [`${at}: tracking must be an object`];
  const errors: string[] = [];
  for (const key of Object.keys(t)) if (!["title", "labels", "closeOnMerge"].includes(key)) errors.push(`${at}: tracking has no setting "${key}"`);
  if (t.title !== undefined) {
    const { pattern, types, fallback } = t.title ?? {};
    if (typeof pattern !== "string" || !pattern.includes("{subject}")) errors.push(`${at}: tracking.title.pattern must be a text with {subject}`);
    else {
      for (const [, name] of pattern.matchAll(/\{([^}]*)\}/g)) {
        if (!["type", "number", "subject"].includes(name!)) errors.push(`${at}: tracking.title.pattern has {${name}}; it holds {type}, {number} and {subject}`);
      }
    }
    if (typeof types !== "object" || types === null || Array.isArray(types)
      || Object.entries(types).some(([label, type]) => !label.trim() || typeof type !== "string" || !TYPE_WORD.test(type))) {
      errors.push(`${at}: tracking.title.types maps labels to lower-case type words such as fix`);
    }
    if (typeof fallback !== "string" || !TYPE_WORD.test(fallback)) errors.push(`${at}: tracking.title.fallback is a lower-case type word such as chore`);
  }
  if (t.labels !== undefined) {
    if (typeof t.labels !== "object" || t.labels === null || Array.isArray(t.labels)) errors.push(`${at}: tracking.labels must be an object`);
    else {
      for (const [moment, change] of Object.entries<any>(t.labels)) {
        if (!["start", "review", "merge"].includes(moment)) errors.push(`${at}: tracking.labels has no moment "${moment}"; it has start, review and merge`);
        else if (typeof change !== "object" || change === null || Object.keys(change).some((k) => k !== "add" && k !== "remove")
          || (change.add !== undefined && !isLabels(change.add)) || (change.remove !== undefined && !isLabels(change.remove))) {
          errors.push(`${at}: tracking.labels.${moment} is { add?: [labels], remove?: [labels] }`);
        }
      }
    }
  }
  if (t.closeOnMerge !== undefined && typeof t.closeOnMerge !== "boolean") errors.push(`${at}: tracking.closeOnMerge is true or false`);
  return errors;
}

const BROWSER_KEYS = ["start", "prepare", "port", "ready", "startTimeout", "signIn", "visible", "image", "playwright", "conveyorPlaywright", "foundryPlaywright", "offline", "optionalHosts", "tests", "ticketChecks", "suite", "unmet"];
const STRINGS = (v: unknown) => Array.isArray(v) && v.every((t) => typeof t === "string" && t);

/** The browser step's settings. The image is named by its digest, and its tag must carry the version in `playwright`: the lockfile's, unless `conveyorPlaywright` is set. */
function validateBrowser(at: string, browser: unknown): string[] {
  if (browser === undefined) return [];
  const errors: string[] = [];
  const error = (text: string) => errors.push(`${at}: browser ${text}`);
  if (!browser || typeof browser !== "object" || Array.isArray(browser)) return [`${at}: browser must be an object`];
  const b = browser as { [k: string]: any };
  for (const key of Object.keys(b)) if (!BROWSER_KEYS.includes(key)) error(`has an unknown setting "${key}"`);
  if (typeof b.start !== "string" || !b.start.trim()) error("needs a start command");
  if (b.prepare !== undefined && !STRINGS(b.prepare)) error("prepare must be a list of commands");
  if (!Number.isInteger(b.port) || b.port < 1 || b.port > 65535) error("needs a port");
  if (typeof b.ready !== "string" || !b.ready.startsWith("/") || b.ready.startsWith("//")) error("ready must be a path below the app, such as /login");
  if (b.startTimeout !== undefined && durationMs(b.startTimeout) === null) error("startTimeout is not a duration");
  if (!STRINGS(b.visible) || !b.visible.length) error("needs a list of visible paths");
  if (typeof b.playwright !== "string" || !/^\d+\.\d+\.\d+$/.test(b.playwright)) error("playwright is a version such as 1.59.1: the lockfile's, unless conveyorPlaywright is set");
  else if (typeof b.image !== "string" || !b.image.includes(`:v${b.playwright}`) || !/@sha256:[0-9a-f]{64}$/.test(b.image)) {
    error(`image must name the Playwright ${b.playwright} image by its digest (...:v${b.playwright}-...@sha256:...)`);
  }
  if ([b.conveyorPlaywright, b.foundryPlaywright].some((v) => v !== undefined && typeof v !== "boolean")) error("conveyorPlaywright is true or false");
  if (b.optionalHosts !== undefined && !STRINGS(b.optionalHosts)) error("optionalHosts must be a list of host names");
  if (b.offline !== undefined) {
    if (!STRINGS(b.offline)) error("offline must be a list of regular expressions");
    else for (const pattern of b.offline) { try { new RegExp(pattern); } catch { error(`offline has "${pattern}", which is not a regular expression`); } }
  }
  if (b.tests !== undefined && (typeof b.tests?.run !== "string" || !b.tests.run.trim() || b.tests.report?.format !== "junit" || typeof b.tests.report?.path !== "string")) {
    error("tests needs run (a command) and report (junit, with a path)");
  }
  if (b.ticketChecks !== undefined && b.ticketChecks !== "evidence" && b.ticketChecks !== "keep") error('ticketChecks is "evidence" or "keep"');
  if (b.unmet !== undefined && b.unmet !== "open" && b.unmet !== "stop") error('unmet is "open" or "stop"');
  if (b.ticketChecks === "keep" && (typeof b.suite !== "string" || !b.suite.trim() || b.suite.startsWith("/") || b.suite.includes(".."))) error("keeping ticket checks needs suite, a folder of the repository");
  if (b.signIn !== undefined) {
    const s = b.signIn;
    if (!s || typeof s.at !== "string" || !s.at.startsWith("/") || typeof s.submit !== "string" || !Array.isArray(s.fields) || !s.fields.length
      || s.fields.some((f: any) => typeof f?.selector !== "string" || (typeof f.value !== "string") === (typeof f.env !== "string"))) {
      error("signIn needs at (a path), fields (a selector and a value or an env name each) and submit");
    } else if (s.fields.some((f: any) => f.env !== undefined) && typeof s.file !== "string") error("signIn reads env names from a file, which it does not name");
  }
  return errors;
}
