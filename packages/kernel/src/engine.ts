// The runner: it asks the router what is next, gives that step its input, runs
// it and records it. Every step is recorded here, so a workflow cannot skip it.
import { bothNames, byEitherName, hasEitherName } from "./names.ts";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Artifacts } from "./artifacts.ts";
import type { Backends } from "./backends.ts";
import { durationMs, hashOf } from "./canonical.ts";
import { LocalExecutor, type Executor, type Workspace } from "./executor.ts";
import { judge, settle } from "./gates.ts";
import {
  changedDependencyFiles, changedFolders, lockedFolders, CONFIG_FILES, dependencyChanges, DependencyStop, describeChanges, missingPackages, installable, installCommand, REGISTRY_PRESET, stageCommands,
} from "./dependencies.ts";
import { asOutput, picturesFor, runBrowser, type BrowserOutput } from "./browse.ts";
import { acceptChecks, keepChecks } from "./checks.ts";
import { runChecks, SECOND_LOOK, type ChecksOutput } from "./ticket-checks.ts";
import { git, mergeTree, revParse } from "./git.ts";
import { repoPath } from "./repo-path.ts";
import { PAGE_LIST, preflight } from "./preflight.ts";
import { capturePagesAt, capturePictures, runCapture, type CaptureOutput } from "./capture.ts";
import { SITE_URL, siteLoaded, siteLoadOf } from "./site.ts";
import { applyUpdates, checkUpdates, cleanUrls, recheckUpdates, type Repair, type SiteUpdateResult } from "./site-update.ts";
import { siteVerdictOf } from "./site-verdict.ts";
import { parseJunit, type TestReport, type TestStatus } from "./junit.ts";
import { limitsTold, plannedProtected, stepInput, fitOf, waitsForList } from "./input.ts";
import { addLinks, inFlight, type InFlight } from "./links.ts";
import { ticketMatches } from "./migrate-tickets.ts";
import type { Event, JournalStore } from "./journal.ts";
import { saveVersion, type Loaded } from "./load.ts";
import { classify, type ErrorClass } from "./errors.ts";
import { DIAGNOSER, DIAGNOSIS_SCHEMA, explainInput, factsOf, fitted, ruled } from "./diagnosis.ts";
import { exportTrace, traceparent } from "./otel.ts";
import { route, type Decision } from "./router.ts";
import { finals, OUTAGE_REASON, runKind, standing } from "./standing.ts";
import { asJson, changeSize, evaluate, redact, sizeBefore, targetOf, tooBig, type ChangeLimits, type RuleInput } from "./rules.ts";
import { mismatch, outputSchema } from "./schema.ts";
import type {
  AgentDef, Definitions, Environment, GateCommand, Json, McpLock, McpServer, Project, RunState, StepDef, StepRecord, Ticket, Usage, Workflow,
} from "./types.ts";
import { openRefused, opensNetwork, validate, validateWorkflow } from "./validate.ts";
import { VERSION } from "./version.ts";

export interface Manifest {
  engine: string;
  definitions: { commit: string | null; pinned: boolean; hash: string };
  workflow: string;
  project: string;
  image: string | null;
  claudeCode: string | null;
  /** The pinned Pi, when the image carries it. */
  pi?: string | null;
  baseCommit: string;
  /** Set when the run starts from its target branch as that is when it first starts, not as it was when it was made. */
  follows?: boolean;
  agents: { [name: string]: string };
  mcpLockHash: string | null;
  ticket: Ticket;
  ticketHash: string;
  /** The artifact holding the definitions this run uses, so a resume needs no reload. */
  bundle: string;
  /** The trace context of the call that started the run, when it gave one. */
  traceparent?: string;
  /** Set for a run whose planning step is offered the other tickets on their way and may say it waits for them. */
  tracked?: true;
}

export interface Bundle {
  workflow: Workflow;
  project: Project;
  environment: Environment;
  lock: McpLock | null;
  /** The MCP servers the workflow's steps and agents name. */
  mcp: { [name: string]: McpServer };
  /** Every project, for a tracked run: the tickets on their way and the links it adds may be of any of them. */
  projects?: { [id: string]: Project };
  /** The agent asked once, as the run ends, about a stop no written rule knows; without it the general fallback shows. */
  diagnoser?: AgentDef;
}

/** The target branch's commit a run merged in, from which its own change is read; nothing when it merged none. */
const merged = (bundle: Bundle, past: readonly StepRecord[]): string | undefined => fitOf(bundle.workflow, past)?.target;

/** The manifest a run was made with, on the base commit it started from. */
export function manifestOf(events: readonly Event[]): Manifest {
  const based = events.findLast((e) => e.type === "run.based");
  const manifest: Manifest = events[0]!.payload.manifest;
  return based ? { ...manifest, baseCommit: based.payload.baseCommit } : manifest;
}

/** Every gate of the run's workflow, once each. */
function gatesOf({ workflow, project }: Bundle): GateCommand[] {
  const all = Object.values(workflow.steps).flatMap((s) => (s.kind !== "gate" ? [] : Array.isArray(s.gates) ? s.gates : project.gates));
  return all.filter((gate, i) => all.findIndex((g) => g.name === gate.name && g.run === gate.run) === i);
}

/**
 * The call after which a run ends: the `visit`th finished call of an agent, counted from 1. A step that is an agent's
 * own is one call; a browser step with a judge is one call of the judge when it took the second look (`secondLook`).
 */
export interface StopAfter { agent: string; visit: number }

export interface DriveOptions { stopAfter?: StopAfter }

export interface EngineOptions {
  store: JournalStore;
  dataDir: string;
  executor?: Executor;
  backends?: Backends;
  otlpEndpoint?: string;
  warn?: (message: string) => void;
  /** Tries again after a passing error in provision or setup: how many, and the fixed wait between. Default 2 and 5 seconds. */
  stageRetries?: number;
  stageBackoffMs?: number;
  /** How long the diagnoser may take before the fallback shows. Default 5 minutes. */
  diagnosisMs?: number;
  /** The first wait of a run that could not reach the model; it doubles each time in a row, up to 30 minutes. Default 1 minute. */
  outageWaitMs?: number;
  /** List-price dollars that may be spent in 24 hours; once reached, no diagnosis is asked for. The scheduler holds runs by it too. */
  dailyCapUsd?: number;
}

interface Result {
  status: StepRecord["status"];
  output: Json;
  usage?: Usage;
  artifacts?: { [name: string]: string };
  error?: string;
  /** Set on every error: what kind it was. */
  errorClass?: ErrorClass;
  /** A usage limit's expected end. */
  resumeAt?: number;
  /** Set when the step used up its turns. */
  limit?: "turns";
}

/** The files a try left when it reached its own limit, which the next try of that step goes on from. */
interface Kept { step: string; visit: number; ref: string; error: string }

export class ValidationError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`definitions are not valid:\n${errors.map((e) => `  ${e}`).join("\n")}`);
    this.errors = errors;
  }
}

/**
 * Which finished steps are calls of an agent: the steps that run it, and the browser steps that took their second look
 * with it, which have no step of their own for it.
 */
export function callsOf(workflow: Workflow, agent: string): (e: Event) => boolean {
  return (e) => {
    const def = workflow.steps[e.step!];
    if (def?.kind === "agent") return def.agent.name === agent;
    return def?.kind === "browser" && def.judge?.name === agent && (e.payload.output as { secondLook?: unknown } | null)?.secondLook === true;
  };
}

/** The finished step executions, which is all routing reads. */
export function history(events: Event[]): StepRecord[] {
  return finals(events).map((e) => ({ step: e.step!, status: e.payload.status, output: e.payload.output, ...(e.payload.error && { error: e.payload.error }) }));
}

/**
 * The work a try of this step is to go on from, read from the journal so that a restart finds it too. A retry that
 * names a step starts it over; one after an engine error, which names none, leaves the kept work as it was.
 */
function keptWork(events: Event[], step: string, visit: number): Kept | null {
  let kept: Kept | null = null;
  for (const e of events) {
    if (e.type === "run.retried" && e.payload.from !== null) kept = e.payload.continues ?? null;
    else if (e.type === "step.finished" && e.payload.continues) kept = { step: e.step!, visit: e.payload.visit, ref: e.payload.ref, error: e.payload.error };
  }
  return kept?.step === step && kept.visit === visit ? kept : null;
}

/** The ids of the workflows a project offers: its default, its `workflows` list and its labels' choices. */
export function workflowsOf(project: Project): string[] {
  return [...new Set([project.workflow, ...(Array.isArray(project.workflows) ? project.workflows : []), ...Object.values(project.labels ?? {})])];
}

/** A workflow as one project sees it: its own, from factory/workflows/<project>/, else a shared one. */
export function workflowOf(definitions: Definitions, projectId: string, id: string): Workflow | undefined {
  const own = byEitherName(definitions.projectWorkflows ?? {}, projectId);
  if (own && Object.hasOwn(own, id)) return own[id];
  return Object.hasOwn(definitions.workflows, id) ? definitions.workflows[id] : undefined;
}

export function selectWorkflow(project: Project, ticket: Ticket): string {
  const match = Object.entries(project.labels ?? {}).find(([label]) => hasEitherName(ticket.labels, label));
  return match ? match[1] : project.workflow;
}

export function parseTicket(value: unknown): Ticket {
  const t = value as Partial<Ticket>;
  if (!t || typeof t.id !== "string" || !t.id || typeof t.title !== "string") throw new Error("a ticket needs an id and a title");
  const strings = (list: unknown, name: string): string[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string")) throw new Error(`ticket ${name} must be a list of strings`);
    return list;
  };
  const priority = t.priority ?? 3;
  if (!Number.isInteger(priority)) throw new Error("ticket priority must be a whole number");
  return {
    id: t.id, title: t.title, body: t.body ?? "", comments: strings(t.comments, "comments"),
    labels: strings(t.labels, "labels"), priority,
    ...(typeof t.branch === "string" && { branch: t.branch }),
    ...(t.revise && { revise: t.revise }),
  };
}

/** What a try is told of the tries it goes on from: the work they left. */
interface Going { continues?: { from: string; error: string } }

const AGENT_STOP_MS = 20_000;
const OUTAGE_WAIT_MAX_MS = 30 * 60_000;

/** How many failing tests a gate's result names; the rest are counted. */
const MAX_LISTED = 100;
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const tail = (text: string, length: number) => (text.length > length ? text.slice(-length) : text);

export class Engine {
  store: JournalStore;
  artifacts: Artifacts;
  #dataDir: string;
  /** The data folder: journal, mirrors, cache and runs. */
  get dataDir(): string { return this.#dataDir; }
  #executor: Executor;
  #backends: Backends;
  #otlp: string | undefined;
  #warn: (message: string) => void;
  #stageRetries: number;
  #stageBackoffMs: number;
  #outageWaitMs: number;
  #diagnosisMs: number;
  #dailyCapUsd: number | undefined;
  /** The daily cap, which the diagnosis is held against and the scheduler defaults to. */
  get dailyCapUsd(): number | undefined { return this.#dailyCapUsd; }

  constructor(options: EngineOptions) {
    this.store = options.store;
    this.#dataDir = resolve(options.dataDir);
    this.artifacts = new Artifacts(this.#dataDir);
    this.#executor = options.executor ?? new LocalExecutor();
    this.#backends = options.backends ?? {};
    this.#otlp = options.otlpEndpoint;
    this.#warn = options.warn ?? (() => {});
    this.#stageRetries = options.stageRetries ?? 2;
    this.#stageBackoffMs = options.stageBackoffMs ?? 5000;
    this.#outageWaitMs = options.outageWaitMs ?? 60_000;
    this.#diagnosisMs = options.diagnosisMs ?? 5 * 60_000;
    this.#dailyCapUsd = options.dailyCapUsd;
  }

  #started: Promise<void> | undefined;
  #stopping = false;
  #stopper = new AbortController();
  #driving = new Set<Promise<unknown>>();

  /** True once stop() has been called: no run begins a step. */
  get stopping(): boolean { return this.#stopping; }

  /**
   * A graceful stop. No run begins another step; a step under way may finish for
   * `limitMs`, then it is abandoned (the run resumes it from its last checkpoint).
   * Returns once every run has torn down its workspace, so no container is left.
   */
  async stop(limitMs: number): Promise<void> {
    this.#stopping = true;
    const idle = () => Promise.allSettled([...this.#driving]);
    const timer = setTimeout(() => this.#stopper.abort(new Error("the service is stopping")), limitMs);
    try {
      await idle();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Has the executor remove what killed engines left behind, once per engine. */
  start(): Promise<void> {
    return (this.#started ??= (async () => {
      try {
        await this.#executor.sweep?.();
      } catch (error) {
        this.#warn(`leftovers of earlier runs were not removed: ${(error as Error).message}`);
      }
    })());
  }

  /** Validates, pins the run's inputs and records them as the run's first event. */
  async createRun(request: {
    loaded: Loaded; root: string; project: string; ticket: Ticket; graph?: Workflow; traceparent?: string;
    /** The id of the workflow to run instead of the one the project and the ticket's labels pick. */
    workflow?: string;
    /** The commit the run starts from instead of the project's branch head. */
    base?: string;
    /** Offers its planning step the other tickets on their way, and links those the step says it waits for. */
    tracked?: true;
  }): Promise<string> {
    const { definitions, commit } = request.loaded;
    const errors = validate(definitions);
    if (errors.length) throw new ValidationError(errors);
    const project = byEitherName(definitions.projects, request.project);
    if (!project) throw new Error(`project "${request.project}" does not exist`);
    const ticket = parseTicket(request.ticket);
    const named = request.workflow === undefined ? undefined : workflowOf(definitions, project.id, request.workflow);
    if (request.workflow !== undefined && !named) throw new Error(`workflow "${request.workflow}" does not exist`);
    const workflow = request.graph ?? named ?? workflowOf(definitions, project.id, selectWorkflow(project, ticket))!;
    if (request.graph) {
      const problems = validateWorkflow(workflow, definitions);
      if (!project.gates?.length && Object.values(workflow.steps ?? {}).some((s) => s.kind === "gate" && !Array.isArray(s.gates))) {
        problems.push(`project "${project.id}" has no gates for workflow "${workflow.id}"`);
      }
      if (problems.length) throw new ValidationError(problems);
    }
    if (opensNetwork(workflow) && definitions.workflows[workflow.id] !== workflow) {
      throw new ValidationError([openRefused(`project "${project.id}"`, workflow)]);
    }
    const missing = this.#missing(workflow);
    if (missing.length) throw new Error(missing.join("\n"));
    const agentsOf = Object.values(workflow.steps).flatMap((s) => (s.kind === "agent" ? [s.agent] : s.kind === "browser" && s.judge ? [s.judge] : []));
    const servers = [...Object.values(workflow.steps).flatMap((s) => (s.kind === "mcp" ? [s.server] : [])), ...agentsOf.flatMap((a) => a.mcp)];
    const mcp = Object.fromEntries([...new Set(servers)].sort().map((name) => [name, definitions.mcp[name]!]));
    const stale = servers.length ? ((await this.#backends.mcp?.check(Object.values(mcp), definitions.lock)) ?? []) : [];
    if (stale.length) throw new ValidationError(stale);
    if (Object.values(workflow.steps).some((s) => s.kind === "deliver")) {
      const problems = (await this.#backends.deliver!.check?.(project)) ?? [];
      if (problems.length) throw new ValidationError(problems);
      const refused = await this.#backends.deliver!.refuses?.(project, ticket);
      if (refused) throw new Error(refused);
    }

    const repo = repoPath(request.root, this.#dataDir, project.repo);
    const bundle: Bundle = {
      workflow,
      project: { ...project, repo },
      environment: byEitherName(definitions.environments, project.environment)!,
      lock: definitions.lock,
      mcp,
      ...(request.tracked && { projects: definitions.projects }),
      ...(definitions.agents[DIAGNOSER] && { diagnoser: definitions.agents[DIAGNOSER] }),
    };
    const runId = `r-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const manifest: Manifest = {
      engine: VERSION,
      definitions: { commit: request.graph ? null : commit, pinned: !request.graph && commit !== null, hash: hashOf(bundle) },
      workflow: workflow.id,
      project: project.id,
      ...((await this.#executor.describe?.(bundle.environment)) ?? { image: null, claudeCode: null }),
      baseCommit: await revParse(repo, request.base ?? project.branch ?? "HEAD"),
      ...(request.base === undefined && { follows: true }),
      agents: Object.fromEntries(agentsOf.map((a) => [a.name, a.model])),
      mcpLockHash: definitions.lock ? hashOf(definitions.lock) : null,
      ticket,
      ticketHash: hashOf(ticket),
      bundle: await this.artifacts.write(runId, JSON.stringify(bundle)),
      ...(request.traceparent && { traceparent: request.traceparent }),
      ...(request.tracked && { tracked: true as const }),
    };
    // A plain folder's version is kept, so the run can be replayed against it after the folder has changed.
    if (!request.graph) await saveVersion(this.#dataDir, request.loaded);
    await this.store.append(runId, { type: "run.manifest", payload: { manifest } });
    // The manifest is the snapshot: the ticket, the definitions and the base commit, pinned.
    await this.store.append(runId, { type: "stage.finished", payload: { stage: "snapshot", status: "succeeded" } });
    return runId;
  }

  /** A part of every run that no workflow can leave out: its workspace made, set up and removed. */
  async #stage<T>(runId: string, stage: "provision" | "setup" | "dependencies" | "teardown", work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      await this.store.append(runId, { type: "stage.started", payload: { stage, attempt } });
      try {
        const result = await work();
        await this.store.append(runId, { type: "stage.finished", payload: { stage, attempt, status: "succeeded" } });
        return result;
      } catch (error) {
        const { errorClass } = classify(error);
        // Only a passing error is tried again, and never the removal of a workspace.
        const retry = stage !== "teardown" && errorClass === "passing" && attempt <= this.#stageRetries
          && !(await this.store.cancelRequested(runId));
        await this.store.append(runId, {
          type: "stage.finished",
          payload: { stage, attempt, status: "error", error: (error as Error).message, errorClass, ...(retry && { retrying: true }) },
        });
        if (!retry) throw Object.assign(error as Error, { errorClass });
        await sleep(this.#stageBackoffMs);
      }
    }
  }

  #missing(workflow: Workflow): string[] {
    return Object.entries(workflow.steps)
      .filter(([, s]) => ((s.kind === "agent" || s.kind === "mcp" || s.kind === "deliver") && !this.#backends[s.kind]) || (s.kind === "browser" && s.judge && !this.#backends.agent))
      .map(([id, s]) => `step "${id}" is of kind ${s.kind}, which this engine cannot run yet`);
  }

  async manifest(runId: string): Promise<Manifest> {
    const events = await this.store.events(runId);
    if (!events[0]) throw new Error(`run "${runId}" does not exist`);
    return manifestOf(events);
  }

  async bundle(runId: string): Promise<Bundle> {
    return JSON.parse(await this.artifacts.read(runId, (await this.manifest(runId)).bundle));
  }

  /**
   * Runs, or resumes, until the run ends, waits for a person, or the engine is stopped. With `stopAfter` the run also ends,
   * cancelled, as soon as the `visit`th finished call of the agent is recorded: that step's commit is kept in the run's
   * repository, and nothing after it runs or is paid for.
   */
  drive(runId: string, options: DriveOptions = {}): Promise<RunState> {
    const driven = this.#drive(runId, options);
    this.#driving.add(driven);
    return driven.finally(() => this.#driving.delete(driven));
  }

  async #drive(runId: string, options: DriveOptions): Promise<RunState> {
    await this.start();
    if (this.#stopping) return "running";
    let manifest = await this.manifest(runId);
    const release = await this.store.claim(runId);
    if (!release) return "running";
    try {
      let events = await this.store.events(runId);
      // A retry after the end makes the run unfinished again.
      const ended = events.findLast((e) => e.type === "run.finished" || e.type === "run.retried");
      if (ended?.type === "run.finished") return ended.payload.state;
      if (await this.store.cancelRequested(runId)) return await this.#finish(runId, "cancelled", "cancelled on request", false);
      // A parked run is left alone until its resume time.
      const row = await this.store.run(runId);
      if (row?.state === "parked" && (row.resumeAt ?? 0) > Date.now()) return "parked";
      // Left as it is, for an engine that has the backends.
      const missing = this.#missing((await this.bundle(runId)).workflow);
      if (missing.length) {
        this.#warn(`${runId} is left alone: ${missing.join("; ")}`);
        return (await this.store.run(runId))!.state;
      }

      // Set when an engine error already ended the run, before its workspace was removed.
      let endedOn: RunState | undefined;
      try {
        const bundle: Bundle = JSON.parse(await this.artifacts.read(runId, manifest.bundle));
        const based = await this.#rebase(runId, manifest, bundle, events);
        if (based === "parked") return "parked";
        manifest = based;
        await this.store.append(runId, { type: events.some((e) => e.type === "run.started") ? "run.resumed" : "run.started" });
        await this.#markInterrupted(runId, events);
        const workspace = await this.#stage(runId, "provision", () => this.#executor.prepare(this.#prepareRequest(runId, manifest, bundle)));
        // Once set up, the workspace is the one a diagnosis of an engine error runs in, before it is removed.
        let ready = false;
        try {
          await this.#stage(runId, "setup", async () => workspace.setup?.());
          ready = true;
          const last = this.#lastRef(events);
          await workspace.reset(last ?? manifest.baseCommit);
          // Setup installed what the base commit names; a resumed run's changed packages come back.
          // A site project never uses the dependency stage: its site-update step installs, with plugins and patches on.
          if (last && !bundle.project.site) await this.#dependencies(runId, bundle, workspace, manifest, manifest.baseCommit, last, merged(bundle, history(events)));
          // The site's database is never put back, so a resumed or retried run starts again from the snapshot.
          const load = siteLoaded(bundle.workflow, history(events)) ? siteLoadOf(bundle.project, bundle.environment) : null;
          if (load && workspace.loadSite) await this.#stage(runId, "setup", () => workspace.loadSite!(load, AbortSignal.timeout(30 * 60_000)));
          for (;;) {
            events = await this.store.events(runId);
            if (await this.store.cancelRequested(runId)) return await this.#finish(runId, "cancelled", "cancelled on request", false);
            // Left as it stands: the next process resumes from the last checkpoint.
            if (this.#stopping) return "running";
            const decision = route(bundle.workflow, history(events));
            if (decision.type === "end") return await this.#finish(runId, decision.state, decision.reason, true, undefined, workspace);
            const done = await this.#execute(runId, manifest, bundle, workspace, events, decision);
            if (done === "waiting") {
              await this.store.append(runId, { type: "run.waiting" });
              return "waiting";
            }
            if (done === "stopped") return "running";
            if (options.stopAfter && await this.#reached(runId, bundle.workflow, options.stopAfter)) {
              return await this.#finish(runId, "cancelled", `stopped after call ${options.stopAfter.visit} of ${options.stopAfter.agent}`, false);
            }
            // The run was parked by the step; the workspace and its container go in the finally below.
            if (done === "parked") return "parked";
          }
        } catch (error) {
          return (endedOn = await this.#failed(runId, error, ready ? workspace : undefined));
        } finally {
          await this.#stage(runId, "teardown", () => workspace.dispose());
        }
      } catch (error) {
        // A removal that failed after the run ended is in its teardown stage event; the end stays as it was written.
        if (endedOn) return endedOn;
        return await this.#failed(runId, error);
      }
    } finally {
      await release();
    }
  }

  #prepareRequest(runId: string, manifest: Manifest, bundle: Bundle): Parameters<Executor["prepare"]>[0] {
    return {
      runId, project: bundle.project.id, dir: join(this.#dataDir, "runs", runId), repo: bundle.project.repo,
      baseCommit: manifest.baseCommit, environment: bundle.environment, image: manifest.image,
      ...(bundle.project.egress && { egress: bundle.project.egress }),
      ...(manifest.ticket.revise?.merge && { merge: manifest.ticket.revise.merge }),
    };
  }

  /** Ends a run on an error the engine met: a dependency stop needs a person, any other fails it. */
  #failed(runId: string, error: unknown, workspace?: Workspace): Promise<RunState> {
    if (error instanceof DependencyStop) return this.#finish(runId, "needs_person", error.message, false, undefined, workspace);
    return this.#finish(runId, "failed", `engine error: ${(error as Error).message}`, false, classify(error).errorClass, workspace);
  }

  /** Whether the newest finished step is the `visit`th finished call of the agent. A step that failed counts: it was called. */
  async #reached(runId: string, workflow: Workflow, stop: StopAfter): Promise<boolean> {
    const records = finals(await this.store.events(runId));
    const calls = callsOf(workflow, stop.agent);
    return records.length > 0 && calls(records.at(-1)!) && records.filter(calls).length === stop.visit;
  }

  /** The commit the project's target branch holds now. */
  async #newest(project: Project): Promise<string> {
    await this.#backends.deliver?.refresh?.(project);
    return revParse(project.repo, project.branch ?? "HEAD");
  }

  /**
   * As a run first starts, its base moves to the target branch of that moment. A run that waited for other tickets
   * is parked when the branch cannot be read: the old commit may lack the change it waited for.
   */
  async #rebase(runId: string, manifest: Manifest, bundle: Bundle, events: Event[]): Promise<Manifest | "parked"> {
    if (!manifest.follows || events.some((e) => e.type === "run.started" || e.type === "run.based")) return manifest;
    let baseCommit: string;
    try {
      baseCommit = await this.#newest(bundle.project);
    } catch (error) {
      if (events.some((e) => e.type === "run.held" && Array.isArray(e.payload.waitsFor))) {
        const reason = `the target branch could not be read: ${(error as Error).message}`;
        await this.store.append(runId, { type: "run.parked", payload: { reason, resumeAt: Date.now() + 60_000 } });
        return "parked";
      }
      this.#warn(`${runId} starts from ${manifest.baseCommit.slice(0, 12)}: the target branch could not be read: ${(error as Error).message}`);
      return manifest;
    }
    if (baseCommit === manifest.baseCommit) return manifest;
    await this.store.append(runId, { type: "run.based", payload: { baseCommit } });
    return { ...manifest, baseCommit };
  }

  async answerGate(runId: string, step: string, choice: string, comment = "", traceparent?: string): Promise<void> {
    await this.manifest(runId);
    const release = await this.store.claim(runId);
    if (!release) throw new Error(`run "${runId}" is busy in another process`);
    try {
      const gate = standing(await this.store.events(runId)).gate;
      if (gate?.step !== step || (await this.store.run(runId))?.finishedAt) throw new Error(`run "${runId}" is not waiting at "${step}"`);
      if (!gate.choices.includes(choice)) throw new Error(`"${choice}" is not one of: ${gate.choices.join(", ")}`);
      if (gate.expired) throw new Error(`the gate "${step}" has expired; resume the run to end it`);
      await this.store.append(runId, { type: "gate.answered", step, payload: { visit: gate.visit, choice, comment, ...(traceparent && { traceparent }) } });
    } finally {
      await release();
    }
  }

  /** Stops a run. `relink` names the tickets it now waits for, when a link added after it started is why. */
  async cancel(runId: string, traceparent?: string, relink?: string[]): Promise<RunState> {
    await this.manifest(runId);
    await this.#requestCancel(runId, traceparent, relink);
    return this.drive(runId);
  }

  /** Asks the run to stop: the drive loop ends it before its next step, and a run no process is driving ends at its next drive. */
  async #requestCancel(runId: string, traceparent?: string, relink?: string[]): Promise<void> {
    if ((await this.store.run(runId))?.finishedAt) return;
    const payload = { ...(traceparent && { traceparent }), ...(relink?.length && { relink }) };
    await this.store.append(runId, { type: "run.cancel_requested", ...(Object.keys(payload).length && { payload }) });
  }

  /**
   * Links the tickets a successful planning step says this one waits for: only those it was offered that are still not
   * merged or closed, each on its own, so that a refused one (such as a cycle) is warned of and skipped. Any link added
   * stops the run before its next step, as a link added from outside does.
   */
  async #planned(runId: string, manifest: Manifest, bundle: Bundle, offered: InFlight[], output: Json): Promise<void> {
    const out = output as { too_big?: Json; missing_packages?: Json; wait_for?: Json } | null;
    if (!out || out.too_big !== undefined || (Array.isArray(out.missing_packages) && out.missing_packages.length)) return;
    const named = (Array.isArray(out.wait_for) ? out.wait_for : []).flatMap((w) => {
      const { ticket, why } = (w ?? {}) as { ticket?: Json; why?: Json };
      return typeof ticket === "string" ? [{ ticket, why: typeof why === "string" ? why : undefined }] : [];
    });
    const runs = await this.store.runs();
    const definitions = { projects: bundle.projects ?? {} };
    const relinked: string[] = [];
    for (const w of named) {
      const item = offered.find((o) => o.ticket === w.ticket);
      if (!item) continue;
      const newest = runs
        .filter((r) => runKind(r.workflow) === "new" && bothNames(item.project).includes(r.project) && ticketMatches(r, item.ticket))
        .reduce<(typeof runs)[number] | null>((a, r) => (!a || r.createdAt >= a.createdAt ? r : a), null);
      if (newest && (await this.store.events(newest.runId)).some((e) => e.type === "change.outcome")) continue;
      try {
        const { added } = await addLinks(this.store, definitions, manifest.ticket.id, [w.ticket], "planner", w.why);
        if (added.length) relinked.push(w.ticket);
      } catch (error) {
        this.#warn(`${runId}: ${manifest.ticket.id} was not linked after ${w.ticket}: ${(error as Error).message}`);
      }
    }
    if (relinked.length) await this.#requestCancel(runId, undefined, relinked);
  }

  /**
   * Goes on with a failed or needs_person run, from a checkpoint, as new journal events: the finished steps
   * are reused and the rest runs again. By default the checkpoint is just before the step that failed.
   * A step that reached its own limit goes on from the files it left, unless `from` names it, which starts it over.
   * The caller drives the run after it.
   */
  async retry(runId: string, options: { from?: string; traceparent?: string } = {}): Promise<{ keep: number; from: string | null; continues?: true }> {
    const { baseCommit } = await this.manifest(runId);
    const release = await this.store.claim(runId);
    if (!release) throw new Error(`run "${runId}" is busy in another process`);
    try {
      const events = await this.store.events(runId);
      const ended = events.findLast((e) => e.type === "run.finished" || e.type === "run.retried");
      if (ended?.type !== "run.finished") throw new Error(`run "${runId}" has not finished, so there is nothing to retry`);
      const { state, reason, routed } = ended.payload;
      if (state !== "failed" && state !== "needs_person") throw new Error(`run "${runId}" ${state}; only a failed or needs_person run can be retried`);
      const records = finals(events);
      let keep: number;
      let continues: Kept | undefined;
      if (options.from) {
        keep = records.findIndex((r) => r.step === options.from);
        if (keep < 0) throw new Error(`step "${options.from}" has not finished in run "${runId}"; it ran: ${[...new Set(records.map((r) => r.step))].join(", ") || "nothing"}`);
      } else if (!routed) {
        // An engine error, such as a workspace that could not be made: every finished step stands.
        keep = records.length;
      } else {
        const last = records.at(-1);
        if (!last || last.payload.status === "succeeded") throw new Error(`run "${runId}" did not stop on a failed step; name one with --from`);
        keep = records.length - 1;
        const { kind, errorClass, resumeAt, ref, visit, error } = last.payload;
        if (kind === "agent" && errorClass === "limit" && resumeAt === undefined && ref !== (records[keep - 1]?.payload.ref ?? baseCommit)) {
          continues = { step: last.step!, visit, ref, error };
        }
      }
      const from = records[keep]?.step ?? null;
      await this.store.append(runId, {
        type: "run.retried",
        payload: { keep, from, was: { state, reason }, ...(continues && { continues }), ...(options.traceparent && { traceparent: options.traceparent }) },
      });
      return { keep, from, ...(continues && { continues: true as const }) };
    } finally {
      await release();
    }
  }

  async #finish(runId: string, state: RunState, reason: string, routed: boolean, errorClass?: ErrorClass, workspace?: Workspace): Promise<RunState> {
    // What a person is to look at: the result the run stopped on, such as the failed gates and their output.
    const records = state === "needs_person" ? history(await this.store.events(runId)) : [];
    const stopped = records.at(-1);
    // A person's no to a protected file is the last record; the rule is named by the gate it answered.
    const named = [stopped, records.at(-2)].map((r) => (r?.output as { rules?: { blocked?: string[] } } | null)?.rules?.blocked ?? []).find((b) => b.length) ?? [];
    // An agent that found the work too big, or packages missing, says why itself; the rule that may have led to it adds nothing.
    if (stopped?.status === "failed" && stopped.error) reason = `stopped at "${stopped.step}": ${stopped.error}`;
    else if (named.length) reason = `${reason} (rule: ${named.join(", ")})`;
    const payload = { state, reason, routed, ...(errorClass && { errorClass }), ...(stopped && { stopped: { step: stopped.step, output: stopped.output } }) };
    // Before the end is written, so that whatever reports the run already finds the diagnosis.
    if (state === "failed" || state === "needs_person") await this.#explain(runId, payload, workspace);
    await this.store.append(runId, { type: "run.finished", payload });
    if (this.#otlp) {
      try {
        await exportTrace(this.#otlp, await this.store.events(runId));
      } catch (error) {
        this.#warn(`trace of ${runId} was not exported: ${(error as Error).message}`);
      }
    }
    return state;
  }

  /**
   * Asks the run's pinned diagnoser, once, about a stop no written rule knows, and records its answer as run.diagnosed.
   * It never changes how the run ends: any failure leaves the general fallback, with a warning.
   */
  async #explain(runId: string, payload: { [k: string]: unknown }, workspace?: Workspace): Promise<void> {
    const events = await this.store.events(runId);
    const ending: Event = { runId, seq: (events.at(-1)?.seq ?? 0) + 1, at: Date.now(), type: "run.finished", step: null, attempt: null, payload };
    const facts = factsOf([...events, ending]);
    if (!facts || ruled(facts) || this.#stopping || !this.#backends.agent || await this.store.cancelRequested(runId)) return;
    const manifest = manifestOf(events);
    const bundle: Bundle = JSON.parse(await this.artifacts.read(runId, manifest.bundle));
    const agent = bundle.diagnoser;
    if (!agent) return;
    const cap = this.#dailyCapUsd;
    if (cap !== undefined && await this.store.spent(Date.now() - 86_400_000) >= cap) {
      this.#warn(`${runId}: no diagnosis was made: the daily cap of $${cap} is reached`);
      return;
    }
    const retried = events.findLast((e) => e.type === "run.retried")?.seq ?? -1;
    const stage = events.findLast((e) => e.type === "stage.finished" && e.seq > retried);
    // A workspace that could not be made or set up is not made again for this.
    const broken = facts.stage !== null || (stage?.payload.status === "error" && ["provision", "setup"].includes(stage.payload.stage));
    let made: Workspace | undefined;
    try {
      if (!workspace) {
        if (broken) return;
        workspace = made = await this.#executor.prepare(this.#prepareRequest(runId, manifest, bundle));
      }
      const signal = AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(this.#diagnosisMs)]);
      const done = await this.#backends.agent.run({
        runId, signal, traceparent: traceparent(runId, DIAGNOSER, ending.seq), workspace, agent, input: explainInput(facts, manifest.ticket),
        schema: DIAGNOSIS_SCHEMA, servers: [], lock: null, gates: [], services: [],
      });
      signal.throwIfAborted();
      const diagnosis = fitted(done.output);
      if (!diagnosis) throw new Error("the answer has no usable what and fix");
      await this.store.append(runId, { type: "run.diagnosed", payload: { ...diagnosis, model: agent.model, usage: done.usage } });
    } catch (error) {
      this.#warn(`${runId}: no diagnosis was made: ${redact((error as Error)?.message ?? String(error))}`);
    } finally {
      if (made) await made.dispose().catch((error: Error) => this.#warn(`${runId}: the diagnosis workspace was not removed: ${error.message}`));
    }
  }

  #lastRef(events: Event[]): string | undefined {
    return finals(events).at(-1)?.payload.ref;
  }

  /** A step that was running when the engine stopped is recorded as such; it runs again. */
  async #markInterrupted(runId: string, events: Event[]): Promise<void> {
    const started = events.findLast((e) => e.type === "step.started");
    if (!started) return;
    const after = events.filter((e) => e.seq > started.seq && e.step === started.step);
    if (after.some((e) => e.type === "step.finished" || e.type === "step.interrupted" || e.type === "gate.opened")) return;
    await this.store.append(runId, {
      type: "step.interrupted", step: started.step!, attempt: started.attempt!, payload: { visit: started.payload.visit },
    });
  }

  async #execute(
    runId: string, manifest: Manifest, bundle: Bundle, workspace: Workspace, events: Event[], decision: Decision & { type: "run" },
  ): Promise<"done" | "waiting" | "stopped" | "parked"> {
    const id = decision.step;
    const step = bundle.workflow.steps[id]!;
    const past = history(events);
    const visit = past.filter((r) => r.step === id).length + 1;
    // Events of an earlier try of this visit, before a retry, are history: they count as attempts but not as failures.
    const retriedAt = events.findLast((e) => e.type === "run.retried")?.seq ?? 0;
    const before = events.filter((e) => e.step === id && e.payload.visit === visit);
    const mine = before.filter((e) => e.seq > retriedAt);
    const startRef = this.#lastRef(events) ?? manifest.baseCommit;
    let attempt = before.filter((e) => e.type === "step.started").length;
    // A try stopped by a usage limit, or followed by one that goes on from it, is not a failure of the step.
    const tries = mine.filter((e) => e.type === "step.finished");
    let failures = tries.filter((e) => !e.payload.parked && !e.payload.continues).length;
    let continued = tries.filter((e) => e.payload.continues && !e.payload.parked).length;
    let kept = keptWork(events, id, visit);
    // How many tries in a row, ending with the last, could not reach the model.
    let outages = tries.length - 1 - tries.findLastIndex((e) => e.payload.errorClass !== "unreachable");
    const append = (type: Event["type"], payload: { [k: string]: unknown }) =>
      this.store.append(runId, { type, step: id, attempt, payload: { visit, ...payload } });
    const started = async (input: { [k: string]: Json }) => {
      attempt++;
      await append("step.started", {
        kind: step.kind, input, inputHash: hashOf(input), startRef: kept?.ref ?? startRef, loop: decision.loop,
        model: step.kind === "agent" ? step.agent.model : undefined,
        baseline: step.kind === "gate" && step.record === "baseline" ? true : undefined,
      });
    };
    // A site project's steps and an agent with the network open never lead to the dependency stage.
    const noDependencies = !!bundle.project.site || (step.kind === "agent" && step.network === "open");
    const finished = async (result: Result, final: boolean, parked = false, mayContinue = false): Promise<Kept | null> => {
      let ref = await workspace.checkpoint(past.length + 1);
      let stop: DependencyStop | undefined;
      const update = step.kind === "update" ? result.output as { moved: boolean; target: string; conflicts: string[] } | null : null;
      // A lockfile with conflict markers cannot be fetched from: the fix that resolves it leads to the fetch.
      if (!noDependencies && (step.kind === "agent" || step.kind === "command" || (update?.moved && !changedFolders(update.conflicts).length))) {
        // A step that changed a manifest or lockfile leads to the one stage that fetches packages, or stops the run.
        try {
          if (await this.#dependencies(runId, bundle, workspace, manifest, startRef, ref, update?.target ?? merged(bundle, past))) ref = await workspace.checkpoint(past.length + 1);
        } catch (error) {
          if (!(error instanceof DependencyStop)) throw error;
          stop = error;
        }
      }
      // Packages the planner named that no lockfile holds are installed in the same one stage, then kept with the run.
      if (step.kind === "agent" && result.status === "succeeded" && workspace.fetchDependencies && !noDependencies) {
        const names = await missingPackages(workspace.repository, ref, result.output);
        if (names.length && await installable(workspace.repository, ref, names)) {
          await this.#stage(runId, "dependencies", () => workspace.fetchDependencies!({
            base: manifest.baseCommit, commands: [{ fetch: installCommand(names), build: "npm rebuild" }],
            hosts: [REGISTRY_PRESET.npm], configs: CONFIG_FILES,
          }));
          ref = await workspace.checkpoint(past.length + 1);
        }
      }
      // A try that changed no file has nothing to go on from.
      const goesOn = mayContinue && ref !== (kept?.ref ?? startRef);
      await append("step.finished", { kind: step.kind, ...result, ref, final: final && !goesOn, ...(parked && { parked: true }), ...(goesOn && { continues: true }) });
      if (stop) throw stop;
      return goesOn ? { step: id, visit, ref, error: result.error! } : null;
    };

    if (step.kind === "human") {
      let opened = mine.find((e) => e.type === "gate.opened");
      // A gate that may go on by itself does at its first visit when the plan lists no protected file; a re-plan waits.
      const auto = step.auto === "unprotected" && visit === 1 && !plannedProtected(bundle.workflow, bundle.project, past).length;
      if (!opened) {
        const input = stepInput(bundle.workflow, bundle.project, manifest.ticket, past, id);
        await started(input);
        opened = await append("gate.opened", {
          question: input.question, choices: step.choices, expiresAt: Date.now() + durationMs(step.timeout)!,
        });
        if (!auto) return "waiting";
      }
      let answered = mine.find((e) => e.type === "gate.answered");
      if (!answered && auto) answered = await append("gate.answered", { choice: "approve", comment: "", via: "auto" });
      if (answered) {
        await finished({ status: "succeeded", output: { choice: answered.payload.choice, comment: answered.payload.comment } }, true);
      } else if (Date.now() > opened.payload.expiresAt) {
        await append("gate.expired", {});
        await finished({ status: "failed", output: { choice: null, comment: "no answer before the timeout" } }, true);
      } else return "waiting";
      return "done";
    }

    if (kept) {
      await workspace.reset(kept.ref);
      if (!noDependencies) await this.#dependencies(runId, bundle, workspace, manifest, startRef, kept.ref, merged(bundle, past));
    }
    for (;;) {
      let input: { [k: string]: Json };
      try {
        const wantsDiff = (step.kind === "agent" || step.kind === "deliver") && step.in.includes("diff");
        // A likely secret is never put in front of an agent or into the journal.
        const diff = wantsDiff ? redact(await workspace.diff(merged(bundle, past) ?? await this.#ownFrom(manifest, workspace), startRef)) : undefined;
        const size = limitsTold(step, bundle.project) ? await this.#size(bundle, manifest, workspace, past, startRef) : undefined;
        // A tracked run's planning step is offered the other tickets on their way.
        const offered = manifest.tracked && waitsForList(step) ? await inFlight(this.store, { projects: bundle.projects ?? {} }, manifest) : undefined;
        input = stepInput(bundle.workflow, bundle.project, manifest.ticket, past, id, diff, size, offered);
      } catch (error) {
        await started({ definition: step as unknown as Json });
        await finished({ status: "error", output: null, error: (error as Error).message, errorClass: "engine" }, true);
        return "done";
      }
      await started(input);
      const result = await this.#perform(runId, id, visit, step, input, bundle, manifest, workspace, startRef,
        kept ? { continues: { from: startRef, error: kept.error } } : {}, past);
      // Abandoned by a stop, not failed: nothing is recorded, and the step runs again from its start.
      if (this.#stopper.signal.aborted) return "stopped";
      // Only a passing error is tried again, and a command that exits nonzero.
      const retryable = (result.status === "error" && result.errorClass === "passing") || (result.status === "failed" && step.kind === "command");
      if (retryable && this.#stopping && failures < (step.retries ?? 0)) return "stopped";
      const stopped = await this.store.cancelRequested(runId);
      const retry = retryable && failures < (step.retries ?? 0) && !stopped;
      // A subscription usage limit parks the run until its limit lifts; an agent then goes on from the files it has here.
      const park = result.status === "error" && result.errorClass === "limit" && result.resumeAt !== undefined && !stopped;
      // A model that cannot be reached parks it too, for longer each time in a row.
      const lost = result.status === "error" && result.errorClass === "unreachable" && !stopped;
      if (lost) result.resumeAt = Date.now() + Math.min(this.#outageWaitMs * 2 ** outages, OUTAGE_WAIT_MAX_MS);
      else outages = 0;
      // Out of turns: the next try goes on from these files in a session of its own.
      const mayContinue = step.kind === "agent" && (park || lost || (result.limit === "turns" && !stopped
        && continued < (step.continues ?? 0)));
      const next = await finished(result, !retry && !park && !lost, park || lost, mayContinue);
      if (step.kind === "agent" && result.status === "succeeded" && Array.isArray(input.inFlight)) {
        await this.#planned(runId, manifest, bundle, input.inFlight as unknown as InFlight[], result.output);
      }
      if (park || lost) {
        const why = lost ? `${OUTAGE_REASON} at "${id}": ${redact(result.error!).split("\n")[0]!.slice(0, 300)}` : `usage limit at "${id}"`;
        await this.store.append(runId, {
          type: "run.parked", step: id, attempt,
          payload: { visit, step: id, cause: lost ? "outage" : "limit", resumeAt: result.resumeAt, reason: `${why}; goes on at ${new Date(result.resumeAt!).toISOString()}` },
        });
        return "parked";
      }
      if (next) {
        kept = next;
        continued++;
        if (this.#stopping) return "stopped";
        await workspace.reset(kept.ref);
        continue;
      }
      if (!retry) return "done";
      failures++;
      await workspace.reset(kept?.ref ?? startRef);
      await sleep(durationMs(step.backoff ?? "1s")!);
    }
  }

  /** Where a revision's own change starts: its base commit, or what git made by itself of merging the base branch into it. */
  async #ownFrom(manifest: Manifest, workspace: Workspace): Promise<string> {
    const merged = manifest.ticket.revise?.merge;
    return merged ? (await mergeTree(workspace.repository, manifest.baseCommit, merged)).tree : manifest.baseCommit;
  }

  /** What a revised change request holds as a step starts, and the commit it is measured against; nothing for any other run. */
  async #size(bundle: Bundle, manifest: Manifest, workspace: Workspace, past: StepRecord[], startRef: string): Promise<Json | undefined> {
    const target = targetOf(manifest.ticket.revise);
    if (!target) return undefined;
    // Until an agent has worked, the tree can still hold the merge's conflict markers.
    const touched = past.some((r) => bundle.workflow.steps[r.step]?.kind === "agent");
    const size = touched ? await changeSize(workspace.repository, target, startRef)
      : await sizeBefore(workspace.repository, manifest.baseCommit, target, manifest.ticket.revise?.merge);
    return { ...size, against: target };
  }

  /**
   * After a step: when it changed a manifest or lockfile, fetches the packages in one recorded stage, or ends the
   * run when the project's policy is to stop. What a merged base branch changed is already the project's, so it
   * stops nothing and is fetched. Returns whether it fetched.
   */
  async #dependencies(
    runId: string, bundle: Bundle, workspace: Workspace, manifest: Manifest, from: string, to: string,
    /** The target branch's commit the run merged in, from which its own change is then read. */
    target?: string,
  ): Promise<boolean> {
    const files = await changedDependencyFiles(workspace.repository, from, to);
    const changed = changedFolders(files);
    if (!changed.length) return false;
    if ((bundle.project.dependencies ?? "fetch-only") === "stop") {
      const since = target ?? (manifest.ticket.revise?.merge ? await this.#ownFrom(manifest, workspace) : from);
      const own = await changedDependencyFiles(workspace.repository, since, to);
      if (own.length) {
        const changes = await dependencyChanges(workspace.repository, since, to);
        const named = describeChanges(changes) || `changed ${own.join(", ")}`;
        throw new DependencyStop(`dependencies changed: ${named}`);
      }
    }
    if (!workspace.fetchDependencies) return false;
    const folders = await lockedFolders(workspace.repository, to, changed);
    if (!folders.length) return false;
    const hosts = [...new Set(folders.map((f) => REGISTRY_PRESET[f.ecosystem]))];
    const dirs = [...new Set(folders.map((f) => f.dir))];
    const configs = dirs.flatMap((dir) => CONFIG_FILES.map((c) => (dir === "." ? c : `${dir}/${c}`)));
    await this.#stage(runId, "dependencies", () => workspace.fetchDependencies!({
      base: target ?? manifest.baseCommit, commands: folders.map(stageCommands).map((c) => ({ fetch: c.fetch, build: c.build })),
      hosts, configs: [...new Set(configs)],
    }));
    return true;
  }

  /** Runs one attempt under its timeout, stopping it too when the run is cancelled. */
  async #perform(
    runId: string, id: string, visit: number, step: StepDef, input: { [k: string]: Json },
    bundle: Bundle, manifest: Manifest, workspace: Workspace, head: string, going: Going, past: StepRecord[],
  ): Promise<Result> {
    const stopper = new AbortController();
    const timer = setTimeout(() => stopper.abort(new Error(`timed out after ${step.timeout}`)), durationMs(step.timeout)!);
    const onStop = () => stopper.abort(this.#stopper.signal.reason);
    this.#stopper.signal.addEventListener("abort", onStop, { once: true });
    const watch = setInterval(() => {
      void this.store.cancelRequested(runId).then((yes) => yes && stopper.abort(new Error("cancelled on request")));
    }, 250);
    // An agent is given a moment after the stop to say what it used before it is given up on.
    let grace: NodeJS.Timeout | undefined;
    const aborted = new Promise<never>((_, reject) => stopper.signal.addEventListener("abort", () => {
      grace = setTimeout(() => reject(stopper.signal.reason), step.kind === "agent" ? AGENT_STOP_MS : 0);
    }));
    const context = { runId, signal: stopper.signal, traceparent: traceparent(runId, id, visit), workspace };
    try {
      // The race ends an attempt even when a backend ignores the signal.
      return await Promise.race([this.#kind(step, input, context, bundle, manifest, id, visit, head, going, past), aborted]);
    } catch (error) {
      const { usage, transcript, limit } = error as { usage?: Usage; transcript?: string; limit?: "turns" };
      const artifacts = transcript === undefined ? undefined : { transcript: await this.artifacts.write(runId, transcript) };
      const { errorClass, resumeAt } = classify(error);
      return {
        status: "error", output: null, error: (error as Error).message, errorClass, ...(resumeAt !== undefined && { resumeAt }), ...(limit && { limit }),
        ...(usage && { usage }), ...(artifacts && { artifacts }),
      };
    } finally {
      this.#stopper.signal.removeEventListener("abort", onStop);
      clearTimeout(grace);
      clearTimeout(timer);
      clearInterval(watch);
    }
  }

  /** The report a gate command wrote, read as data; null when there is none or it holds no tests. */
  async #readReport(workspace: Workspace, path: string, signal: AbortSignal): Promise<TestReport | null> {
    const { exitCode, output } = await workspace.run(`cat -- ${shellQuote(path)}`, signal);
    return exitCode === 0 ? parseJunit(output) : null;
  }

  async #kind(
    step: StepDef, input: { [k: string]: Json }, context: { runId: string; signal: AbortSignal; traceparent: string; workspace: Workspace },
    bundle: Bundle, manifest: Manifest, id: string, visit: number, head: string, going: Going, past: StepRecord[],
  ): Promise<Result> {
    const { runId, workspace, signal } = context;
    const checked = (output: Json): Result => {
      const schema = outputSchema(step, bundle.lock);
      const problem = schema ? mismatch(schema, output) : null;
      return problem
        ? { status: "error", output, error: `the result does not match its schema: ${problem}`, errorClass: "invalid" }
        : { status: "succeeded", output };
    };
    switch (step.kind) {
      case "command": {
        const run = () => workspace.run((input.command as string | undefined) ?? step.run, signal);
        // The local executor confines nothing, so it has no network to open.
        const { value: { exitCode, output }, hosts } = step.network !== "open" ? { value: await run(), hosts: undefined }
          : workspace.openNetwork ? await workspace.openNetwork(run) : { value: await run(), hosts: [] as string[] };
        return {
          status: exitCode === 0 ? "succeeded" : "failed",
          output: { exitCode, output: tail(output.trim(), 8000), ...(hosts && { hosts }) },
          artifacts: { log: await this.artifacts.write(runId, output) },
        };
      }
      case "gate": {
        const baseline = step.record === "baseline";
        const known = new Set((input.baselineFailures as string[] | undefined) ?? []);
        const was = (input.baselineTests ?? {}) as { [gate: string]: { [id: string]: TestStatus } };
        const results: { name: string; exitCode: number; output: string; reran?: boolean }[] = [];
        const logs: { [name: string]: string } = {};
        const failingTests: { gate: string; test: string; message: string }[] = [];
        const preexistingTests: { gate: string; test: string }[] = [];
        const removed: { gate: string; test: string }[] = [];
        const newlySkipped: { gate: string; test: string }[] = [];
        const unstable: { gate: string; tests: string[] }[] = [];
        const unchecked: string[] = [];
        const failures: string[] = [];
        const preexisting: string[] = [];
        const tests: { [gate: string]: { [id: string]: TestStatus } } = {};
        const failed: string[] = [];
        let failingCount = 0;

        for (const gate of input.gates as unknown as GateCommand[]) {
          const attempt = async () => {
            // Every command starts from the services as setup left them, and from no old report.
            await workspace.resetServices?.();
            if (gate.report) await workspace.run(`rm -f -- ${shellQuote(gate.report.path)}`, signal);
            const ran = await workspace.run(gate.run, signal);
            const report = gate.report ? await this.#readReport(workspace, gate.report.path, signal) : null;
            return { ...ran, report };
          };
          const base = baseline ? null : { failed: known.has(gate.name), ...(was[gate.name] && { tests: was[gate.name] }) };
          let run = await attempt();
          let judgement = judge(run, base);
          let reran = false;
          let unsteady: string[] = [];
          if (!baseline && judgement.charged.length) {
            // The same tree once more: a different answer is not this change's failure.
            const again = await attempt();
            const second = judge(again, base);
            reran = true;
            const settled = settle(judgement, second);
            unsteady = settled.unstable;
            if (settled.unstable.length) {
              judgement = { ...judgement, charged: settled.charged };
              if (!settled.charged.length && again.exitCode === 0) run = again;
            }
          }
          logs[gate.name] = await this.artifacts.write(runId, run.output);
          results.push({ name: gate.name, exitCode: run.exitCode, output: tail(run.output.trim(), 2000), ...(reran && { reran }) });
          if (run.exitCode !== 0) failed.push(gate.name);
          if (run.report) tests[gate.name] = run.report.tests;
          if (unsteady.length) unstable.push({ gate: gate.name, tests: unsteady });
          if (baseline) {
            if (run.exitCode !== 0 && !run.report) unchecked.push(gate.name);
            continue;
          }
          for (const test of judgement.charged.slice(0, MAX_LISTED)) failingTests.push({ gate: gate.name, test, message: run.report?.messages[test] ?? "" });
          for (const test of judgement.preexisting) preexistingTests.push({ gate: gate.name, test });
          for (const test of judgement.removed) removed.push({ gate: gate.name, test });
          for (const test of judgement.newlySkipped) newlySkipped.push({ gate: gate.name, test });
          if (judgement.unchecked) unchecked.push(gate.name);
          failingCount += judgement.charged.length;
          if (judgement.charged.length) failures.push(gate.name);
          else if (run.exitCode !== 0 && (judgement.preexisting.length || judgement.unchecked)) preexisting.push(gate.name);
        }
        // The rules read the run's own diff, so no workflow can leave them out of a gate.
        const rules = input.rules && !baseline
          ? await evaluate(workspace.repository, merged(bundle, past) ?? manifest.baseCommit, head, input.rules as unknown as RuleInput, manifest.ticket.revise?.merge, targetOf(manifest.ticket.revise)) : undefined;
        const ruleFailures = (rules?.blocked ?? []).map((r) => `rule:${r}`);
        const failing = baseline ? failed : [...failures, ...ruleFailures];
        // Only a protected file the plan did not list stops the gate: that is for a person to allow, not for the fixer.
        const askProtected = !baseline && !failures.length && rules && rules.blocked.length === 1 && rules.blocked[0] === "protected-path"
          ? [...new Set(rules.findings.filter((f) => f.rule === "protected-path" && f.mode === "block").map((f) => f.allow ?? f.path))] : [];
        return {
          status: baseline || !failing.length ? "succeeded" : "failed",
          // The tests that failed are named first, for the fixer and for a person.
          output: {
            passed: !failing.length, failingTests, failingTestsCount: failingCount, failures: failing, preexisting, preexistingTests, unchecked, unstable, removed,
            newlySkipped, results, ...(askProtected.length && { askProtected }), ...(baseline && { tests }), ...(rules && { rules: asJson(rules) }),
          },
          artifacts: logs,
        };
      }
      case "update": {
        const base = manifest.baseCommit;
        const target = await this.#newest(bundle.project);
        const unmoved: Result = { status: "succeeded", output: { moved: false, target: base, conflicts: [], from: head } };
        if (target === base) return unmoved;
        await workspace.bring(bundle.project.repo, target);
        // A branch moved back holds nothing the run lacks.
        if (await git(workspace.repository, "merge-base", "--is-ancestor", target, base).then(() => true, () => false)) return unmoved;
        const { conflicted } = await mergeTree(workspace.repository, head, target);
        const { exitCode, output } = await workspace.run(`git -c user.name=Conveyor -c user.email=conveyor@localhost merge --no-commit --no-ff ${target} || git ls-files --unmerged | grep -q .`, signal);
        if (exitCode !== 0) throw new Error(`the target branch could not be merged in: ${tail(output.trim(), 2000)}`);
        return { status: "succeeded", output: { moved: true, target, conflicts: conflicted, from: head } };
      }
      case "preflight": {
        const list = await git(workspace.repository, "show", `${manifest.baseCommit}:${PAGE_LIST}`).catch(() => null);
        const result = preflight({ project: bundle.project, list });
        const output = result as unknown as Json;
        return result.passed ? checked(output) : { status: "failed", output, error: result.problems.join("; ") };
      }
      case "site": {
        // Only the URL is handed on: no row, dump text or file name of the snapshot reaches a later prompt.
        const load = siteLoadOf(bundle.project, bundle.environment);
        if (!load) return { status: "failed", output: null, error: "the project or its environment has no site settings" };
        if (!workspace.loadSite) return { status: "failed", output: null, error: "this executor cannot serve a site; run it with the Docker executor" };
        await workspace.loadSite(load, signal);
        return checked({ url: SITE_URL });
      }
      case "site-check":
      case "site-update": {
        // The step installs and updates with the open network; everything it keeps has URL keys and passwords removed.
        if (!siteLoaded(bundle.workflow, past)) return { status: "failed", output: null, error: "no site step has served the site yet" };
        const load = siteLoadOf(bundle.project, bundle.environment);
        if (!load) return { status: "failed", output: null, error: "the project or its environment has no site settings" };
        if (!workspace.loadSite) return { status: "failed", output: null, error: "this executor cannot serve a site; run it with the Docker executor" };
        const options = { run: (command: string) => workspace.run(command, signal), docroot: load.docroot, cms: load.cms };
        const repair = step.kind === "site-update" && step.repair !== undefined;
        const update = repair ? past.findLast((r) => r.status === "succeeded" && bundle.workflow.steps[r.step]?.kind === "site-update") : undefined;
        const repaired = repair ? past.findLast((r) => r.step === step.repair) : undefined;
        if (repair && !update) return { status: "failed", output: null, error: "no site update to check again" };
        // No repair ran: the update's result stands, with no command and no network.
        if (update && !repaired) return checked(update.output);
        const before = update && finals(await this.store.events(runId)).findLast((e) => e.step === update.step)?.payload.ref as string;
        const work = async (): Promise<{ result: object; log: string }> => step.kind === "site-check" ? checkUpdates(options)
          : update ? recheckUpdates({
            ...options, earlier: update.output as unknown as SiteUpdateResult, base: manifest.baseCommit, before: before!,
            repairs: ((repaired!.output as { changes?: Repair[] } | null)?.changes ?? []),
          }) : applyUpdates(options);
        try {
          const { value: { result, log }, hosts } = workspace.openNetwork ? await workspace.openNetwork(work) : { value: await work(), hosts: [] as string[] };
          return { ...checked({ ...result, hosts } as unknown as Json), artifacts: { log: await this.artifacts.write(runId, log) } };
        } catch (error) {
          return { status: "failed", output: null, error: cleanUrls(redact((error as Error).message)) };
        }
      }
      case "site-verdict": {
        const kindOf = (r: StepRecord) => bundle.workflow.steps[r.step];
        const update = past.findLast((r) => r.status === "succeeded" && kindOf(r)?.kind === "site-update");
        const after = past.findLast((r) => r.status === "succeeded" && (kindOf(r) as { compare?: string } | undefined)?.compare !== undefined && kindOf(r)?.kind === "capture");
        if (!update || !after) return { status: "failed", output: null, error: "no site update and compared capture to judge" };
        const judged = past.findLast((r) => r.status === "succeeded" && (kindOf(r) as { pictures?: string } | undefined)?.pictures === after.step);
        const verdict = siteVerdictOf({ update: update.output as never, after: after.output as never, judge: (judged?.output ?? null) as never });
        const output = verdict as unknown as Json;
        if (verdict.passed) return checked(output);
        const named = [...verdict.pages.map((p) => `${p.name}: ${p.reason}`), ...verdict.pending.map((p) => `${p.name} still pending: ${p.reason}`)];
        return { status: "failed", output, error: redact(`the update did not pass: ${named.join("; ")}`).slice(0, 2000) };
      }
      case "capture": {
        if (!workspace.capture) return { status: "failed", output: null, error: "this executor cannot photograph a site; run it with the Docker executor" };
        if (!siteLoaded(bundle.workflow, past)) return { status: "failed", output: null, error: "no site step has served the site yet" };
        const pages = await capturePagesAt(workspace.repository, manifest.baseCommit);
        const earlier = step.compare ? (input.inputs as { [k: string]: Json } | undefined)?.[step.compare] : undefined;
        if (step.compare && !earlier) return { status: "failed", output: null, error: `capture "${step.compare}" has no result to compare with` };
        const before = step.compare ? { step: step.compare, output: earlier as unknown as CaptureOutput } : undefined;
        const result = await runCapture({ workspace, pages, artifacts: this.artifacts, runId, signal, before });
        return result.status === "succeeded" ? checked(result.output) : result;
      }
      case "agent": {
        const given = (input.inputs as { [k: string]: Json } | undefined) ?? {};
        const shown = step.pictures ? given[step.pictures] as { compared?: string } | undefined : undefined;
        // A compared capture shows the pairs that differ; a browser step's output, its own pictures.
        const pictures = !step.pictures ? [] : typeof shown?.compared === "string"
          ? await capturePictures(this.artifacts, runId, shown, given[shown.compared]) : await picturesFor(this.artifacts, runId, shown);
        const call = () => this.#backends.agent!.run({
          ...context, agent: step.agent, input, schema: step.out!, lock: bundle.lock,
          servers: step.agent.mcp.map((name) => bundle.mcp[name]!),
          gates: gatesOf(bundle), services: bundle.environment.services ?? [],
          ...(bundle.environment.packages && { packages: bundle.environment.packages }),
          ...(pictures.length && { pictures }),
          ...(going.continues && { continues: going.continues }),
        });
        // Only an agent step that asks for it runs with the network open; every other one reaches only the model.
        const done = step.network === "open" && workspace.openNetwork ? (await workspace.openNetwork(call)).value : await call();
        // A backend that answers after the stop has not met the step's limit.
        signal.throwIfAborted();
        const artifacts = done.transcript === undefined ? undefined : { transcript: await this.artifacts.write(runId, done.transcript) };
        const result = checked(done.output);
        // The agent's own numbers for the whole work are over the limit: a person splits the ticket, and nothing more is spent.
        const big = result.status === "succeeded" ? tooBig(result.output, input.changeLimits as unknown as ChangeLimits | undefined) : null;
        // Packages no lockfile holds cannot be installed with no network: a person adds them, before a build is paid for.
        // An npm project's missing packages are installed by the one network stage after this step; any other stops the run.
        const wanted = result.status === "succeeded" && !big ? await missingPackages(workspace.repository, head, result.output) : [];
        const missing = wanted.length && (bundle.project.dependencies ?? "fetch-only") === "fetch-only" && workspace.fetchDependencies && !bundle.project.site
          && await installable(workspace.repository, head, wanted) ? [] : wanted;
        const stop = big ? `too big for one change: ${big}`
          : missing.length ? `needs packages the run cannot install: ${missing.join(", ")}` : null;
        return { ...result, ...(stop && { status: "failed" as const, error: stop }), usage: done.usage, ...(artifacts && { artifacts }) };
      }
      case "mcp": {
        const done = await this.#backends.mcp!.call({
          ...context, server: bundle.mcp[step.server]!, lock: bundle.lock, tool: step.tool, args: input.args!,
        });
        return checked(done.output);
      }
      case "deliver": {
        const key = `conveyor:${runId}:${id}:${visit}`;
        const deliverer = this.#backends.deliver!;
        // A run that merged the newest target branch is delivered on it; one that could not make that fit, as it was before.
        const fit = fitOf(bundle.workflow, past);
        const baseCommit = fit?.settled ? fit.target : manifest.baseCommit;
        const shipped = fit && !fit.settled ? fit.from : head;
        // Once more, on exactly what is about to be pushed, so that a later fix cannot skip the rules.
        const rules = await evaluate(workspace.repository, baseCommit, shipped, (input.rules ?? { settings: {}, allowed: [] }) as unknown as RuleInput, manifest.ticket.revise?.merge, targetOf(manifest.ticket.revise));
        if (rules.blocked.length) {
          return { status: "failed", output: { passed: false, failures: rules.blocked.map((r) => `rule:${r}`), rules: asJson(rules) } };
        }
        const request = {
          ...context, key, input: { ...input, ruleFindings: asJson(rules) }, ticket: manifest.ticket, project: bundle.project, baseCommit, head: shipped,
          picture: (artifact: string) => this.artifacts.readBytes(runId, artifact),
        };
        const delivery = (await deliverer.find(request)) ?? (await deliverer.deliver(request));
        const artifacts = delivery.text === undefined ? undefined : { request: await this.artifacts.write(runId, delivery.text) };
        return { status: "succeeded", output: { url: delivery.url, branch: delivery.branch, ...(delivery.oversize && { oversize: delivery.oversize }), ...(delivery.merged && { merged: delivery.merged }) }, ...(artifacts && { artifacts }) };
      }
      case "browser": {
        const settings = bundle.project.browser;
        if (!settings) {
          const output: BrowserOutput = { outcome: "not-set", line: "", broken: false, pages: [], pictures: [], reason: "", notes: [] };
          return { status: "succeeded", output: asOutput(output) };
        }
        const given = (input.inputs ?? {}) as { plan?: Json; implement?: Json; revise?: Json; browse?: Json; writeChecks?: Json; checks?: Json };
        // A revision is compared with the commit the change request was first made on, when this computer holds it.
        let baseCommit = manifest.baseCommit;
        const original = manifest.ticket.revise?.originalBase;
        if (original && original !== baseCommit) {
          baseCommit = await git(workspace.repository, "fetch", "--quiet", "--no-tags", bundle.project.repo, original).then(() => original, () => baseCommit);
        }
        const makeBase = async (commit: string) => {
          const second = await this.#executor.prepare({
            runId: `${runId}-before`, project: bundle.project.id, dir: join(this.#dataDir, "runs", runId, "before"), repo: bundle.project.repo,
            baseCommit: commit, environment: bundle.environment, image: manifest.image, ...(bundle.project.egress && { egress: bundle.project.egress }),
          });
          try {
            await second.setup?.();
          } catch (error) {
            await second.dispose().catch(() => {});
            throw error;
          }
          return second;
        };
        try {
          if (step.checks) {
            // Run again after a rework only when the rework changed the code: the same commit is not judged twice.
            const earlier = (given.checks ?? null) as ChecksOutput | null;
            if (step.revises && earlier && earlier.head === head && !earlier.broken) return { status: "succeeded", output: earlier as unknown as Json };
            // The checks are the checker's: kept in artifacts and the journal, never in the working copy, and handed to the browser container alone.
            const written = (given as { writeChecks?: Json }).writeChecks ?? null;
            // Results are by approved point where the step takes a second look; a run recorded before that goes by check names.
            const listed = step.judge ? (given.plan as { points?: unknown } | null | undefined)?.points : undefined;
            const points = Array.isArray(listed) ? listed.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
            const { checks, rejected } = acceptChecks(written, points.length);
            const named = ((written as { faults?: unknown } | null)?.faults ?? []) as unknown[];
            const faults = step.revises ? [] : named.filter((f): f is string => typeof f === "string" && f.trim() !== "").slice(0, 10);
            const artifact = checks.length ? await keepChecks(this.artifacts, runId, checks) : undefined;
            const judge = step.judge;
            const done = await runChecks({
              runId, settings, ticket: manifest.ticket, baseCommit, head, workspace, signal, artifacts: this.artifacts, makeBase,
              checks, faults, points, earlier, unwritten: step.judge !== undefined && written === null, round: visit, ...(artifact && { artifact }),
              ...(judge && {
                secondLook: async (asked: Json, stop: AbortSignal) => {
                  // The session reads the change as committed, without what the app left in the tree.
                  await workspace.reset(head);
                  const diff = redact(await workspace.diff(await this.#ownFrom(manifest, workspace), head));
                  const pictures = await picturesFor(this.artifacts, runId, given.browse);
                  return this.#backends.agent!.run({
                    ...context, signal: stop, agent: judge, schema: SECOND_LOOK, lock: bundle.lock,
                    input: { definition: judge as unknown as Json, ticket: manifest.ticket as unknown as Json, inputs: { points, diff, checks: asked, pages: ((given.browse as BrowserOutput | null)?.text ?? []) as unknown as Json } },
                    servers: judge.mcp.map((name) => bundle.mcp[name]!),
                    gates: gatesOf(bundle), services: bundle.environment.services ?? [],
                    ...(bundle.environment.packages && { packages: bundle.environment.packages }),
                    ...(pictures.length && { pictures }),
                  });
                },
              }),
            });
            const artifacts = done.transcript === undefined ? undefined : { transcript: await this.artifacts.write(runId, done.transcript) };
            return {
              status: done.status, output: { ...done.output, notes: [...done.output.notes, ...rejected.map((r) => `a check was left out: ${r}`)] } as unknown as Json,
              ...(done.usage && { usage: done.usage }), ...(artifacts && { artifacts }),
            };
          }
          const done = await runBrowser({
            runId, settings, ticket: manifest.ticket, plan: given.plan ?? null, implement: (given.implement ?? given.revise) ?? null, baseCommit, head,
            repository: workspace.repository, workspace, signal, artifacts: this.artifacts, earlier: (given.browse ?? null) as BrowserOutput | null, makeBase,
          });
          return { status: done.status, output: asOutput(done.output) };
        } finally {
          // The app wrote files into the tree; only what the run changed stays.
          await workspace.reset(head).catch(() => {});
        }
      }
      case "human":
        throw new Error("a human step is answered, not run");
    }
  }
}
