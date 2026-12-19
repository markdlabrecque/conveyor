// `foundry bench role`: one role, measured alone from a fixed start. Each trial is a run through the real engine, with the
// case's gates, git, local forge and answer rules; the played backend answers every agent before the measured call, the
// measured call goes to the model under test, and the run ends right after that step is recorded, keeping its commit.
// A writing role is judged by the case's gates and the start's check on that commit in a fresh workspace; a reading role by
// a check over its output. A trial whose input does not hash to the start's pin, or that fails for a reason that is not the model's
// (an expired login, an outage), is void and never scored.
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  Engine, LocalExecutor, callsOf, finals, loadDefinitions, SqliteJournal, workflowOf, type AgentBackend, type Definitions, type Executor, type Json, type RunState,
} from "@foundry/kernel";
import { TicketDeliverer, LocalForge } from "@foundry/trackers";
import type { BenchCase } from "../cases.ts";
import { loadCases } from "../cases.ts";
import { caseWorkflow, ticketCeiling } from "../cost.ts";
import { variantSlug, withModels } from "../models.ts";
import { catches } from "../review/score.ts";
import { driveAnswering, inFreshWorkspace, setUpRevision, setUpWork, tailOf, watched } from "../run.ts";
import { runBrowserCheck } from "./browse.ts";
import { missed } from "./expects.ts";
import { playedStart, type Measured } from "./played.ts";
import { loadStarts, writePin, writes, type Start } from "./start.ts";

export interface RoleTrial {
  start: string;
  /** The start's hash when the trial ran; a result for another hash is not comparable. */
  startHash: string;
  role: string;
  model: string;
  /** The definitions commit the run used, in full. */
  definitions: string;
  trial: number;
  runId: string;
  /** How the run ended: always cancelled when it was stopped after the measured call, as it should be. */
  state: RunState;
  /** Whether the measured step succeeded: a failed one (no valid answer, a limit) scores as a failure. */
  step: { status: string; error: string | null };
  /** The measured call's output, kept for a person's audit; the check reads it for a reading role. */
  output: Json | null;
  /** For a writing role: the case's gates in a fresh workspace on the step's commit, those that failed already on the base left out. */
  gates: { name: string; exitCode: number; baseline: boolean }[] | null;
  check: { exitCode: number; output: string } | null;
  passed: boolean;
  why: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** The model's turns in the measured call. */
  turns: number;
  /** How long the measured call took, from its step's own start and finish; the setup and the checks are not in it. */
  durationMs: number;
  at: string;
}

/**
 * A trial that could not be scored, with its reason; it is never saved as a result. `costUsd` is what it spent, which still
 * counts towards a spend limit. `halt` is set when the fault is the service's or the setup's, not the start's: another
 * trial would meet it again.
 */
export interface VoidTrial { start: string; trial: number; void: string; costUsd: number; halt: boolean }

export interface RoleOptions {
  /** The git repository holding factory/ and factory/bench/. */
  factory: string;
  /** The folder this bench uses; results go to `role/<definitions commit>/<role>=<model>/` in it. */
  data: string;
  /** Where refetchable checkouts, each trial's working copies and its checks go, kept out of `data`; `data` when absent. */
  scratch?: string;
  role: string;
  /** The model to measure; the agent's own when absent. */
  model?: string;
  definitions?: string;
  /** `case/name` or a start's name alone, as `--start` gives them; every start of the role when absent. */
  starts?: string[];
  trials: number;
  agent: AgentBackend;
  executor?: Executor;
  warn?: (message: string) => void;
  /** Starts no further trial once the trials so far have cost this much at list price; trials under way finish. */
  stopAtUsd?: number;
  onStop?: (stop: { stopAtUsd: number; spentUsd: number; leftOut: { start: string; trial: number }[] }) => void;
  onTrial?: (result: RoleTrial) => void;
  onVoid?: (result: VoidTrial) => void;
}

export interface RoleRun { commit: string; model: string; trials: RoleTrial[]; voided: VoidTrial[]; stopped: boolean; /** The reason no further trial was started after a void whose fault is not the start's. */ halted: string | null }

const slug = (id: string) => id.replace("/", ".");

export const roleResultsDir = (data: string, commit: string, role: string, model: string) => join(data, "role", commit, `${role}=${model}`);

export async function savedRoleTrials(data: string, commit: string, role: string, model: string): Promise<RoleTrial[]> {
  const dir = roleResultsDir(data, commit, role, model);
  if (!existsSync(dir)) return [];
  const out: RoleTrial[] = [];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith(".json")).sort()) out.push(JSON.parse(await readFile(join(dir, name), "utf8")));
  return out;
}

/** The starts of a role, chosen by `case/name` or by name; an unknown one is refused. */
export async function startsFor(factory: string, role: string, wanted?: string[]): Promise<Start[]> {
  const all = await loadStarts(await loadCases(factory));
  const ofRole = all.filter((s) => s.role === role);
  if (!ofRole.length) {
    const roles = [...new Set(all.map((s) => s.role))].sort();
    throw new Error(`no start measures ${role}; the roles with starts are ${roles.join(", ") || "none"}`);
  }
  if (!wanted?.length) return ofRole;
  const unknown = wanted.filter((w) => !ofRole.some((s) => s.id === w || s.name === w));
  if (unknown.length) throw new Error(`no start named ${unknown.join(", ")} for ${role}; its starts are ${ofRole.map((s) => s.id).join(", ")}`);
  return ofRole.filter((s) => wanted.some((w) => s.id === w || s.name === w));
}

function agentDef(definitions: Definitions, role: string) {
  const found = Object.values(definitions.agents).find((a) => a.name === role);
  if (!found) throw new Error(`no agent named ${role}`);
  return found;
}

/** The browser is the Docker executor's: a local workspace cannot start the page or run a check, so no trial of such a start could be scored. */
function needBrowser(starts: Start[], executor: Executor | undefined): void {
  const needs = starts.filter((s) => s.case.browser);
  if (needs.length && (!executor || executor instanceof LocalExecutor)) throw new Error(`${needs.map((s) => s.id).join(", ")} need a browser, which only the Docker executor has; run with --executor docker`);
}

/** The most agent minutes a trial of the start can take: the measured agent's own limit, each try of its step counted. */
export function startMinutes(definitions: Definitions, start: Start): number {
  const workflow = caseWorkflow(definitions, start.case.workflow)?.workflow;
  if (!workflow) throw new Error(`case ${start.case.id}: workflow "${start.case.workflow}" does not exist at these definitions`);
  return ticketCeiling(workflow).agents.filter((a) => a.agent === start.measured.agent).reduce((m, a) => Math.max(m, a.minutes / Math.max(a.runs, 1)), 0);
}

export interface RolePlan { commit: string; model: string; starts: { id: string; missing: number; minutes: number }[]; minutes: number }

/** What a run would still have to do: the trials not saved for each start, and the most they could take. */
export async function planRole(options: Pick<RoleOptions, "factory" | "data" | "role" | "model" | "definitions" | "starts" | "trials">): Promise<RolePlan> {
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  if (!loaded.commit) throw new Error("a role bench needs definitions at a commit; the results are kept under it");
  const starts = await startsFor(options.factory, options.role, options.starts);
  const model = options.model ?? agentDef(loaded.definitions, options.role).model;
  const saved = await savedRoleTrials(options.data, loaded.commit, options.role, model);
  const rows = starts.map((s) => {
    const have = saved.filter((t) => t.start === s.id && t.startHash === s.hash).length;
    const missing = Math.max(0, options.trials - have);
    return { id: s.id, missing, minutes: missing * startMinutes(loaded.definitions, s) };
  });
  return { commit: loaded.commit, model, starts: rows, minutes: rows.reduce((t, r) => t + r.minutes, 0) };
}

export async function runRole(options: RoleOptions): Promise<RoleRun> {
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  if (!loaded.commit) throw new Error("a role bench needs definitions at a commit; the results are kept under it");
  const commit = loaded.commit;
  const starts = await startsFor(options.factory, options.role, options.starts);
  const unpinned = starts.filter((s) => s.input === undefined);
  if (unpinned.length) throw new Error(`${unpinned.map((s) => s.id).join(", ")} ${unpinned.length > 1 ? "have" : "has"} no pin; run foundry bench pin first`);
  needBrowser(starts, options.executor);
  const model = options.model ?? agentDef(loaded.definitions, options.role).model;
  const overrides = model === agentDef(loaded.definitions, options.role).model ? {} : { [options.role]: model };
  const swapped = withModels(loaded.definitions, overrides);
  const run = await prepare(options.data, options.scratch ?? options.data, options.executor, options.warn);
  const results: RoleTrial[] = [];
  const voided: VoidTrial[] = [];
  const baselines = new Map<string, Promise<string[]>>();
  const dir = roleResultsDir(options.data, commit, options.role, model);
  const next = new Map<string, number>();
  const saved = await savedRoleTrials(options.data, commit, options.role, model);
  for (const s of starts) next.set(s.id, saved.filter((t) => t.start === s.id && t.startHash === s.hash).length);
  let spent = 0;
  let stopped = false;
  let halted: string | null = null;
  const leftOut: { start: string; trial: number }[] = [];
  for (let n = 1; n <= options.trials && !halted; n++) {
    for (const s of starts) {
      if (halted) break;
      // Saved trials for this start hash are the first ones; only the missing are run.
      if (next.get(s.id)! >= n) continue;
      const number = next.get(s.id)! + 1;
      if (options.stopAtUsd !== undefined && spent >= options.stopAtUsd) {
        stopped = true;
        leftOut.push({ start: s.id, trial: number });
        continue;
      }
      const result = await trial({ run, options, start: s, commit, model, definitions: swapped, number, baselines });
      if ("void" in result) {
        voided.push(result);
        spent += result.costUsd;
        if (result.halt) halted = `${result.start} #${result.trial}: ${result.void}`;
        options.onVoid?.(result);
        continue;
      }
      next.set(s.id, number);
      spent += result.costUsd;
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${slug(s.id)}-${s.hash.slice(0, 10)}-${String(number).padStart(3, "0")}.json`), `${JSON.stringify(result, null, 2)}\n`);
      results.push(result);
      options.onTrial?.(result);
    }
  }
  if (stopped) options.onStop?.({ stopAtUsd: options.stopAtUsd!, spentUsd: spent, leftOut });
  return { commit, model, trials: results, voided, stopped, halted };
}

interface Prepared { engine: Engine; store: SqliteJournal; watch: { current: AgentBackend }; data: string; scratch: string }

async function prepare(data: string, scratch: string, executor?: Executor, warn?: (m: string) => void): Promise<Prepared> {
  const root = join(data, "role-run");
  await mkdir(root, { recursive: true });
  const store = new SqliteJournal(join(root, "journal.sqlite"));
  const watch: { current: AgentBackend } = { current: { run: () => { throw new Error("no trial is running"); } } };
  const engine = new Engine({
    store, dataDir: root,
    backends: { agent: { run: (request) => watch.current.run(request) }, deliver: new TicketDeliverer((p) => new LocalForge(p.tracker!.path as string)) },
    ...(executor && { executor }),
    ...(warn && { warn }),
  });
  return { engine, store, watch, data: root, scratch };
}

interface TrialInput {
  run: Prepared; options: RoleOptions; start: Start; commit: string; model: string; definitions: Definitions; number: number; baselines: Map<string, Promise<string[]>>;
}

/** Runs the start up to and including the measured call. `pinning` reads the input's pin and stops there. */
async function playTo(input: {
  run: Prepared; start: Start; definitions: Definitions; commit: string | null; work: string; agent: AgentBackend; pinning?: boolean;
}): Promise<{ runId: string; state: RunState; answers: { step: string; choice: string }[]; measured: Measured; repo: string; forge: string; withProject: Definitions }> {
  const { run, start, work } = input;
  const c = start.case;
  const { repo, forge, withProject } = await setUpWork(c, input.definitions, work, run.scratch);
  const measured: Measured = { input: null, drift: null, output: null, turns: null, durationMs: null, error: null };
  const played = playedStart(start, input.agent, measured, { ...(input.pinning && { pinning: true }) });
  run.watch.current = watched(played, c, repo, []);
  const ticket = c.revise ? await setUpRevision(c, forge, repo) : c.ticket;
  const runId = await run.engine.createRun({ loaded: { definitions: withProject, commit: input.commit }, root: work, project: `bench-${c.id}`, ticket });
  const { state, answers } = await driveAnswering({
    engine: run.engine, store: run.store, runId, c, drive: (id) => run.engine.drive(id, { stopAfter: start.measured }),
  });
  return { runId, state, answers, measured, repo, forge, withProject };
}

/** The input pin of each start, read by playing the run up to the measured call; the call itself is never made. */
export async function pinStarts(options: { factory: string; data: string; scratch?: string; definitions?: string; executor?: Executor; warn?: (m: string) => void; /** `case/name` or a start's name, as `bench role --start` takes them; every start when absent. */ starts?: string[] }): Promise<{ changed: string[]; skipped: string[] }> {
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  const run = await prepare(options.data, options.scratch ?? options.data, options.executor, options.warn);
  const changed: string[] = [];
  const skipped: string[] = [];
  const all = await loadStarts(await loadCases(options.factory));
  const unknown = (options.starts ?? []).filter((w) => !all.some((s) => s.id === w || s.name === w));
  if (unknown.length) throw new Error(`no start named ${unknown.join(", ")}; the starts are ${all.map((s) => s.id).join(", ")}`);
  const refuse: AgentBackend = { run: () => { throw new Error("pinning never calls the model under test"); } };
  for (const start of all.filter((s) => !options.starts || options.starts.some((w) => s.id === w || s.name === w))) {
    try {
      needBrowser([start], options.executor);
    } catch (error) {
      options.warn?.(`${start.id} is not pinned: ${(error as Error).message}`);
      skipped.push(start.id);
      continue;
    }
    const work = join(run.scratch, "work", `pin-${slug(start.id)}`);
    try {
      const played = await playTo({ run, start, definitions: loaded.definitions, commit: loaded.commit, work, agent: refuse, pinning: true });
      if (!played.measured.input) {
        const errors = (await run.store.events(played.runId)).filter((e) => e.type === "step.finished" && e.payload.error).map((e) => `${e.step}: ${e.payload.error}`);
        const why = [(await run.store.run(played.runId))?.reason, ...errors].filter(Boolean).join("; ");
        throw new Error(`${start.id}: the run never reached call ${start.measured.visit} of ${start.measured.agent} (it ended ${played.state}${why ? `: ${why}` : ""})`);
      }
      if (await writePin(start, played.measured.input)) changed.push(start.id);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return { changed, skipped };
}

async function trial({ run, options, start, commit, model, definitions, number, baselines }: TrialInput): Promise<RoleTrial | VoidTrial> {
  const c = start.case;
  const work = join(options.scratch ?? options.data, "work", `${slug(start.id)}-${variantSlug(commit, { [options.role]: model })}-${number}`);
  try {
    const played = await playTo({ run, start, definitions, commit, work, agent: options.agent });
    const { runId, measured } = played;
    const rows = await run.store.steps(runId);
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((t, r) => t + f(r), 0);
    const voided = (why: string, halt: boolean): VoidTrial => ({ start: start.id, trial: number, void: why, costUsd: sum((r) => r.costUsd), halt });
    if (measured.drift) return voided(`its input no longer hashes to the pin (${measured.drift.actual.slice(0, 12)}, pinned ${measured.drift.expected.slice(0, 12)}); run foundry bench pin`, false);
    const workflow = workflowOf(played.withProject, `bench-${c.id}`, c.workflow)!;
    // Only what the model itself did scores against it: an answer that does not fit its schema, or a limit of the step's own.
    // A login that expired, a model that will not load, an outage or a refused setup says nothing of the model and is void.
    const modelsOwn = (e: { errorClass?: string; resumeAt?: unknown } | null | undefined) => e?.errorClass === "invalid" || (e?.errorClass === "limit" && e.resumeAt === undefined);
    // The judge is a call inside the checks step, which has no step of its own for it: that step ends failed whenever a check is
    // confirmed failing, which is its result and not the judge's, and it swallows most errors the call throws. The call's own
    // answer and error, as the played backend saw them, decide, by the same rule.
    const inStep = Object.values(workflow.steps).some((s) => s.kind === "browser" && s.judge?.name === start.measured.agent);
    if (inStep && measured.input !== null && measured.output === null) {
      const thrown = measured.error;
      const why = `the ${start.measured.agent} call failed${thrown ? ` (${thrown.errorClass}): ${thrown.message}` : ""}`;
      if (!modelsOwn(thrown)) return voided(why, true);
      return {
        start: start.id, startHash: start.hash, role: start.role, model, definitions: commit, trial: number, runId, state: played.state,
        step: { status: "failed", error: thrown?.message ?? null }, output: null, costUsd: sum((r) => r.costUsd), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens),
        turns: measured.turns ?? 0, durationMs: measured.durationMs ?? 0, at: new Date().toISOString(), gates: null, check: null, passed: false, why,
      };
    }
    const calls = finals(await run.store.events(runId)).filter(callsOf(workflow, start.measured.agent));
    const call = calls[start.measured.visit - 1];
    if (!call || measured.input === null) {
      // A usage limit or an outage parks the run with no final step; the run's own reason says which, and when it goes on.
      const reason = (await run.store.run(runId))?.reason;
      return voided(`the run ended ${played.state} before call ${start.measured.visit} of ${start.measured.agent}${reason ? `: ${reason}` : ""}`, true);
    }
    const status = inStep ? "succeeded" : call.payload.status as string;
    const error = inStep ? null : (call.payload.error as string | undefined) ?? null;
    const errorClass = call.payload.errorClass as string | undefined;
    if (status !== "succeeded" && !modelsOwn({ errorClass, resumeAt: call.payload.resumeAt })) return voided(`the ${start.measured.agent} step ${status}${errorClass ? ` (${errorClass})` : ""}${error ? `: ${error}` : ""}`, true);
    const row = rows.find((r) => r.step === call.step && r.visit === call.payload.visit);
    // The step's output is the checks' results; the call's own is what the judge said.
    const output = (inStep ? measured.output : call.payload.output ?? null) as Json;
    const base = {
      start: start.id, startHash: start.hash, role: start.role, model, definitions: commit, trial: number, runId, state: played.state,
      step: { status, error }, output: measured.output ?? output, costUsd: sum((r) => r.costUsd), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens),
      turns: inStep ? measured.turns ?? 0 : row?.turns ?? 0, durationMs: inStep ? measured.durationMs ?? 0 : row?.finishedAt ? row.finishedAt - row.startedAt : 0, at: new Date().toISOString(),
    };
    if (status !== "succeeded") {
      return { ...base, gates: null, check: null, passed: false, why: `the ${start.measured.agent} step ${status}${error ? `: ${error}` : ""}` };
    }
    const { lost, ...judged } = await judge({ run, options, start, definitions: played.withProject, runId, ref: call.payload.ref as string, output, work, repo: played.repo, baselines });
    // The page or the browser was lost while the answer was scored: the model's answer is not what failed.
    if (lost) return voided(`the answer could not be scored: ${lost}`, true);
    return { ...base, ...judged };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Where the run's steps' commits are kept on this computer: a container run's bare repository, else the local workspace. */
const COMMIT_REPO = (data: string, runId: string) => {
  const run = join(data, "runs", runId);
  return existsSync(join(run, "repo.git", "HEAD")) ? join(run, "repo.git") : join(run, "workspace");
};

async function gatesOn(input: { options: RoleOptions; definitions: Definitions; c: BenchCase; from: string; ref: string; tree: string; dir: string; runId: string }): Promise<{ name: string; exitCode: number }[]> {
  return inFreshWorkspace({
    ...(input.options.executor && { executor: input.options.executor }), definitions: input.definitions, environment: input.c.environment, from: input.from,
    ref: input.ref, hidden: [], tree: input.tree, dir: input.dir, runId: input.runId,
  }, async (workspace, signal) => {
    const out: { name: string; exitCode: number }[] = [];
    for (const gate of input.c.gates) out.push({ name: gate.name, exitCode: (await workspace.run(gate.run, signal)).exitCode });
    return out;
  });
}

async function judge(input: {
  run: Prepared; options: RoleOptions; start: Start; definitions: Definitions; runId: string; ref: string; output: Json; work: string; repo: string; baselines: Map<string, Promise<string[]>>;
}): Promise<Pick<RoleTrial, "gates" | "check" | "passed" | "why"> & { lost?: string }> {
  const { start, options, runId, work } = input;
  const c = start.case;
  const check = start.check;
  if (check.faults) {
    // A reader's blocking findings are scored as the labelled reviews are: a fault counts when one finding names it.
    const blocking = ((input.output as { blocking?: unknown } | null)?.blocking ?? []) as unknown[];
    const findings = blocking.filter((b): b is string => typeof b === "string");
    const missed = check.faults.filter((f) => f.severity === "blocking" && !findings.some((b) => catches(b, f)));
    return { gates: null, check: null, passed: missed.length === 0, why: missed.length ? `missed ${missed.map((f) => f.file).join(", ")}` : "named every planted fault" };
  }
  if (check.expects) {
    const problems = missed(input.output, check.expects);
    return { gates: null, check: null, passed: problems.length === 0, why: problems.length ? problems.join("; ") : "the answer is as the start expects" };
  }
  const from = writes(start.role) ? COMMIT_REPO(input.run.data, runId) : input.repo;
  const ref = writes(start.role) ? input.ref : c.base;
  const hidden = [...(check.caseHidden ? [join(c.dir, "hidden")] : []), ...(existsSync(join(start.dir, "hidden")) ? [join(start.dir, "hidden")] : [])];
  let gates: RoleTrial["gates"] = null;
  if (writes(start.role)) {
    // A gate that already failed on the case's base is not charged to the change, as the engine's own baseline does not charge it.
    if (!input.baselines.has(c.id)) {
      input.baselines.set(c.id, gatesOn({ options, definitions: input.definitions, c, from: input.repo, ref: c.base, tree: join(work, "base"), dir: join(options.scratch ?? options.data, "role-run", "checks", `${runId}-base`), runId: `${runId}-base` })
        .then((r) => r.filter((g) => g.exitCode !== 0).map((g) => g.name)));
    }
    const failedAtBase = await input.baselines.get(c.id)!;
    const ran = await gatesOn({ options, definitions: input.definitions, c, from, ref, tree: join(work, "gates"), dir: join(options.scratch ?? options.data, "role-run", "checks", `${runId}-gates`), runId: `${runId}-gates` });
    gates = ran.map((g) => ({ ...g, baseline: g.exitCode !== 0 && failedAtBase.includes(g.name) }));
  }
  const ran = check.run ? await inFreshWorkspace({
    ...(options.executor && { executor: options.executor }), definitions: input.definitions, environment: c.environment, from, ref, hidden, tree: join(work, "checked"),
    dir: join(options.scratch ?? options.data, "role-run", "checks", `${runId}-check`), runId: `${runId}-check`,
    ...(!writes(start.role) && { extra: { "output.json": `${JSON.stringify(input.output)}\n` } }),
  }, async (workspace, signal) => {
    const { exitCode, output } = await workspace.run(check.run!, signal);
    return { exitCode, output: tailOf(output) };
  }) : null;
  // A reader's checks that are code are run in a browser on versions of the page, whatever the answer was.
  const browsed = check.browser ? await runBrowserCheck({
    start, check: check.browser, output: input.output, ...(options.executor && { executor: options.executor }), definitions: input.definitions, from: input.repo,
    work: join(work, "browser"), dir: join(options.scratch ?? options.data, "role-run", "checks", `${runId}-browser`), runId: `${runId}-browser`,
  }) : null;
  const parts = [ran, browsed].filter((p): p is { exitCode: number; output: string } => p !== null);
  const checked = { exitCode: parts.find((p) => p.exitCode !== 0)?.exitCode ?? 0, output: tailOf(parts.map((p) => p.output).join("\n")) };
  if (browsed?.lost) return { gates, check: checked, passed: false, why: `the browser check could not be scored: ${browsed.lost}`, lost: browsed.lost };
  const brokenGates = (gates ?? []).filter((g) => g.exitCode !== 0 && !g.baseline).map((g) => g.name);
  const passed = !brokenGates.length && checked.exitCode === 0;
  const why = brokenGates.length ? `the gates failed: ${brokenGates.join(", ")}` : checked.exitCode === 0 ? "the gates and the start's check passed" : `the start's check failed (exit ${checked.exitCode})`;
  return { gates, check: checked, passed, why };
}

/** Each start's passes out of its saved trials, and the trials that were void and so scored nothing. */
export function formatRoleScores(role: string, model: string, scored: { start: string; trials: number; passed: number; costUsd: number }[], voided: VoidTrial[]): string {
  const lines = [`${role} on ${model}`];
  for (const s of scored) lines.push(`${s.start.padEnd(40)} ${s.trials ? `${s.passed}/${s.trials} passed` : "no trial saved"}, $${s.costUsd.toFixed(2)}`);
  const total = scored.reduce((t, s) => ({ trials: t.trials + s.trials, passed: t.passed + s.passed }), { trials: 0, passed: 0 });
  lines.push(`${"all starts".padEnd(40)} ${total.passed}/${total.trials} passed`);
  if (voided.length) lines.push("", `Void, never scored: ${voided.map((v) => `${v.start} #${v.trial}`).join(", ")}`);
  return lines.join("\n");
}
