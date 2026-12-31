// `convey bench roles`: the replayable role benchmark. A committed suite names the all-Opus baseline, the roles in rounds,
// the trials, the margin and the spend cap. Each role is scored alone with the one-role harness: its starts run on the
// baseline model and on the swapped one, and the reviewer's reviews of the labelled faults are scored too. The rounds of
// whole-run swaps run beside those scores and their verdicts are set next to them, as the captain chose.
// Everything saved is reused, so a rerun after a change pays only for what changed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MODEL_ID, shortVersion, type AgentBackend, type Definitions, type Executor } from "@conveyor/kernel";
import type { BenchCase } from "./cases.ts";
import { loadCases } from "./cases.ts";
import { benchDefinitions, benchHome } from "./factory.ts";
import { compareBench, type Side } from "./compare.ts";
import { caseWorkflow, ceiling } from "./cost.ts";
import { rolesOf, variantKey, withModels, type ModelOverrides } from "./models.ts";
import { countsAsTrial, runBench, savedResults, type TrialResult } from "./run.ts";
import { planRole, runRole, savedRoleTrials, type RoleTrial, type VoidTrial } from "./role/run.ts";
import { loadStarts } from "./role/start.ts";
import { decideOneRole, missedFaults, type OneRoleVerdict, type StartScore, type StartSide } from "./role/verdict.ts";
export { missedFaults };
import { pendingReviews, runReviewBench, savedReviews, type ReviewBenchOptions } from "./review/run.ts";
import { scoreModel, type Score } from "./review/score.ts";
import { loadReviewSet, reviewSetDir } from "./review/set.ts";

export interface RoleSuite {
  /** The model every role runs on in the baseline. */
  baseline: string;
  /** The model each role is swapped to. */
  swapTo: string;
  /** The roles to score, in rounds, cheapest-to-test first. Each role is scored and swapped on its own. */
  rounds: { roles: string[] }[];
  trials: number;
  /**
   * What a swap must hold to be switched: no case with fewer passes than the baseline, and, where a labelled fault set
   * exists for the role, no fault the baseline caught that the swap missed.
   */
  margin: { passes: "no-fewer"; faults: "none-missed" };
  /** The roles that give a verdict, not work: the faults the reviewer set labels are scored for them where it applies. */
  verdictRoles: string[];
  /** The role whose reviews the labelled fault set scores. */
  faultSetRole: string;
  capUsd: number;
}

/** A suite file's default export, checked. */
export function checkSuite(suite: RoleSuite): RoleSuite {
  for (const [name, model] of [["baseline", suite.baseline], ["swapTo", suite.swapTo]] as const) {
    if (!MODEL_ID.test(model)) throw new Error(`the suite's ${name} "${model}" is not a full model id`);
  }
  if (!suite.rounds?.length || suite.rounds.some((r) => !r.roles?.length)) throw new Error("the suite names no rounds of roles to swap");
  if (!Number.isInteger(suite.trials) || suite.trials < 1) throw new Error("the suite's trials must be 1 or more");
  if (!(suite.capUsd > 0)) throw new Error("the suite's capUsd must be above 0");
  return suite;
}

export const suitePath = (root: string) => join(benchHome(root), "factory", "bench", "roles.ts");

export async function loadSuite(root: string): Promise<RoleSuite> {
  const path = suitePath(root);
  if (!existsSync(path)) throw new Error(`there is no suite file at ${path}`);
  return checkSuite(((await import(path)) as { default: RoleSuite }).default);
}

/** The models that put every role on the baseline model; roles already on it need no entry. */
export function baselineOverrides(definitions: Definitions, suite: RoleSuite): ModelOverrides {
  const out: ModelOverrides = {};
  for (const role of rolesOf(definitions)) if (modelOfRole(definitions, role) !== suite.baseline) out[role] = suite.baseline;
  return out;
}

function modelOfRole(definitions: Definitions, role: string): string | undefined {
  const workflows = [...Object.values(definitions.workflows), ...Object.values(definitions.projectWorkflows ?? {}).flatMap((w) => Object.values(w))];
  const agents = [...Object.values(definitions.agents)];
  for (const w of workflows) for (const s of Object.values(w.steps)) {
    if (s.kind === "agent") agents.push(s.agent);
    else if (s.kind === "browser" && s.judge) agents.push(s.judge);
  }
  return agents.find((a) => a.name === role)?.model;
}

/** The names of the agents a case's workflow can run. */
export function rolesReached(definitions: Definitions, c: BenchCase): string[] {
  const workflow = caseWorkflow(definitions, c.workflow)?.workflow;
  if (!workflow) return [];
  const names = new Set<string>();
  for (const step of Object.values(workflow.steps)) {
    if (step.kind === "agent") names.add(step.agent.name);
    else if (step.kind === "browser" && step.judge) names.add(step.judge.name);
  }
  return [...names];
}

export interface SwapRun { round: number; role: string; overrides: ModelOverrides; cases: string[] }

/** The swaps to run: each role of the chosen rounds, with the cases that reach it. A role no case reaches has none. */
export function planSwaps(definitions: Definitions, cases: BenchCase[], suite: RoleSuite, round?: number): SwapRun[] {
  if (round !== undefined && !(Number.isInteger(round) && round >= 1 && round <= suite.rounds.length)) throw new Error(`--round takes 1 to ${suite.rounds.length}`);
  const base = baselineOverrides(definitions, suite);
  const known = rolesOf(definitions);
  const out: SwapRun[] = [];
  suite.rounds.forEach((r, index) => {
    if (round !== undefined && round !== index + 1) return;
    for (const role of r.roles) {
      if (!known.includes(role)) throw new Error(`the suite swaps "${role}", which no agent has; the roles are ${known.join(", ")}`);
      out.push({ round: index + 1, role, overrides: { ...base, [role]: suite.swapTo }, cases: cases.filter((c) => rolesReached(definitions, c).includes(role)).map((c) => c.id) });
    }
  });
  return out;
}

export interface RoleTotals {
  trials: number;
  passes: number;
  /** Mean cost of one ticket, list price. */
  costUsd: number | null;
  /** Mean seconds of one ticket. */
  seconds: number | null;
  /** Mean runs per ticket of the steps that redo work: fixes, reworks and replans. */
  reworkRounds: number | null;
}

export interface RoleVerdict {
  round: number;
  role: string;
  verdict: "switch" | "keep";
  /** In plain words: why. */
  why: string[];
  baseline: RoleTotals | null;
  swapped: RoleTotals | null;
  /** The labelled faults the baseline caught that the swap missed outright, for a role the fault set scores. */
  missedFaults: string[];
}

function totals(sides: Side[]): RoleTotals {
  const trials = sides.reduce((s, x) => s + x.trials, 0);
  const sum = (pick: (s: Side) => number | null) => {
    const known = sides.filter((s) => pick(s) !== null && s.trials);
    return known.length === sides.length && trials ? known.reduce((t, s) => t + pick(s)! * s.trials, 0) / trials : null;
  };
  return {
    trials, passes: sides.reduce((s, x) => s + x.passes, 0),
    costUsd: sum((s) => s.costUsd), seconds: sum((s) => (s.durationMs === null ? null : s.durationMs / 1000)),
    reworkRounds: sum((s) => (s.rounds ? s.rounds.fix + s.rounds.rework + s.rounds.replan : null)),
  };
}

/** The margin applied to one role's results. Pure: the saved numbers in, the verdict out. */
export function decide(input: {
  round: number; role: string; suite: RoleSuite;
  /** Per case the role is reached by: the baseline's side and the swap's side. */
  cases: { id: string; baseline: Side; swapped: Side }[];
  faults?: { baseline: Score; swapped: Score; complete: boolean } | null;
}): RoleVerdict {
  const { round, role, suite } = input;
  const keep = (why: string[], extra: Partial<RoleVerdict> = {}): RoleVerdict => ({ round, role, verdict: "keep", why, baseline: null, swapped: null, missedFaults: [], ...extra });
  const measured = input.cases.filter((c) => c.baseline.trials && c.swapped.trials);
  const faults = input.faults ?? null;
  if (!measured.length && !faults) return keep(["no case reaches this role with results on both sides; nothing measured"]);
  const baseline = measured.length ? totals(measured.map((c) => c.baseline)) : null;
  const swapped = measured.length ? totals(measured.map((c) => c.swapped)) : null;
  const why: string[] = [];
  let ok = true;
  for (const c of measured) {
    if (c.baseline.trials !== c.swapped.trials) { ok = false; why.push(`${c.id}: ${c.baseline.trials} baseline trials against ${c.swapped.trials} swapped, so passes do not compare`); }
    else if (c.swapped.passes < c.baseline.passes) { ok = false; why.push(`${c.id}: ${c.swapped.passes}/${c.swapped.trials} passed against ${c.baseline.passes}/${c.baseline.trials} on ${suite.baseline}`); }
  }
  const missed = faults ? missedFaults(faults.baseline, faults.swapped) : [];
  if (faults && !faults.complete) { ok = false; why.push("the labelled fault set is not fully reviewed on both models, so it is not measured"); }
  if (missed.length) { ok = false; why.push(`missed ${missed.length} fault${missed.length === 1 ? "" : "s"} ${suite.baseline} caught: ${missed.join(", ")}`); }
  if (baseline && swapped && baseline.costUsd !== null && swapped.costUsd !== null && swapped.costUsd >= baseline.costUsd) { ok = false; why.push(`not cheaper: $${swapped.costUsd.toFixed(4)} a ticket against $${baseline.costUsd.toFixed(4)}`); }
  if (ok) why.push(`holds the margin on ${measured.length} case${measured.length === 1 ? "" : "s"}${faults ? " and the fault set" : ""}`);
  return { round, role, verdict: ok ? "switch" : "keep", why, baseline, swapped, missedFaults: missed };
}

/** What one role's verdict rests on: its one-role scores, else its round's whole-run swap. */
export interface RoleOutcome {
  role: string;
  verdict: "switch" | "keep";
  basis: "one-role" | "rounds";
  /** In plain words: why, then what the whole runs said beside it. */
  why: string[];
  oneRole: OneRoleVerdict | null;
  rounds: RoleVerdict;
}

export interface RoleReport {
  definitions: string;
  suite: { baseline: string; swapTo: string; trials: number };
  at: string;
  verdicts: RoleOutcome[];
}

export const rolesDir = (data: string) => join(data, "roles");
export const savedRoleReport = async (data: string, commit: string): Promise<RoleReport | null> => {
  const file = join(rolesDir(data), `${commit}.json`);
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
};

/** The roles a run scores, in the order the suite names them; one round when asked. */
export function suiteRoles(definitions: Definitions, suite: RoleSuite, round?: number): string[] {
  if (round !== undefined && !(Number.isInteger(round) && round >= 1 && round <= suite.rounds.length)) throw new Error(`--round takes 1 to ${suite.rounds.length}`);
  const known = rolesOf(definitions);
  const out: string[] = [];
  suite.rounds.forEach((r, index) => {
    if (round !== undefined && round !== index + 1) return;
    for (const role of r.roles) {
      if (!known.includes(role)) throw new Error(`the suite names "${role}", which no agent has; the roles are ${known.join(", ")}`);
      if (!out.includes(role)) out.push(role);
    }
  });
  return out;
}

export interface RoleBenchOptions {
  factory: string;
  data: string;
  /** Where checkouts and working copies go, kept out of `data`; `data` when absent. */
  scratch?: string;
  suite: RoleSuite;
  definitions?: string;
  /** The folder whose factories/ holds saved plain folder versions, for `definitions` and for saving the version run. */
  versions?: string;
  round?: number;
  /** Overrides the suite's cap for this run. */
  stopAtUsd?: number;
  agent: AgentBackend;
  executor?: Executor;
  warn?: (message: string) => void;
  ask?: ReviewBenchOptions["ask"];
  onTrial?: (r: TrialResult) => void;
  onRoleTrial?: (r: RoleTrial) => void;
  onRoleVoid?: (r: VoidTrial) => void;
  onReview?: ReviewBenchOptions["onReview"];
  onStop?: (spentUsd: number, capUsd: number) => void;
}

/** The first `trials` saved results of each case as it is now, for one variant: later extras of a bigger run do not tilt a comparison. */
function counted(results: TrialResult[], cases: BenchCase[], key: string, trials: number): TrialResult[] {
  return cases.flatMap((c) => results
    .filter((r) => r.case === c.id && r.caseHash === c.hash && countsAsTrial(r) && variantKey(r.definitions, r.overrides ?? {}) === key)
    .sort((a, b) => a.trial - b.trial).slice(0, trials));
}

/** The most agent minutes of the trials of these cases still missing for a variant. */
function missingMinutes(definitions: Definitions, saved: TrialResult[], cases: BenchCase[], key: string, trials: number): number {
  return cases.reduce((total, c) => {
    const missing = Math.max(0, trials - counted(saved, [c], key, trials).length);
    return total + (missing ? ceiling(definitions, [c], missing).minutes : 0);
  }, 0);
}

/** What a run would do, without running: each role's one-role trials still to run, the whole runs still missing, and the most agent minutes they could take. */
export async function planRoleBench(options: Pick<RoleBenchOptions, "factory" | "data" | "suite" | "definitions" | "versions" | "round">) {
  const loaded = await benchDefinitions(options);
  if (!loaded.commit) throw new Error("a role bench needs definitions at a commit; the results are kept under it");
  const commit = loaded.commit;
  const { suite } = options;
  const cases = await loadCases(options.factory);
  const roles = suiteRoles(loaded.definitions, suite, options.round);
  const swaps = planSwaps(loaded.definitions, cases, suite, options.round);
  const base = baselineOverrides(loaded.definitions, suite);
  const baselineCases = cases.filter((c) => swaps.some((s) => s.cases.includes(c.id)));
  const saved = await savedResults(options.data);
  const baseKey = variantKey(loaded.commit, base);
  const baselineMinutes = missingMinutes(withModels(loaded.definitions, base), saved, baselineCases, baseKey, suite.trials);
  const swapMinutes = swaps.map((s) => ({ ...s, minutes: missingMinutes(loaded.definitions, saved, cases.filter((c) => s.cases.includes(c.id)), variantKey(commit, s.overrides), suite.trials) }));
  const starts = await loadStarts(cases);
  const oneRole: { role: string; starts: string[]; models: { model: string; starts: { id: string; missing: number; minutes: number }[]; minutes: number }[]; minutes: number }[] = [];
  for (const role of roles) {
    const own = starts.filter((s) => s.role === role);
    if (!own.length) continue;
    const models = [];
    for (const model of [suite.baseline, suite.swapTo]) {
      const plan = await planRole({ factory: options.factory, data: options.data, role, model, definitions: loaded.commit, ...(options.versions && { versions: options.versions }), trials: suite.trials });
      models.push({ model, starts: plan.starts, minutes: plan.minutes });
    }
    oneRole.push({ role, starts: own.map((s) => s.id), models, minutes: models.reduce((t, m) => t + m.minutes, 0) });
  }
  const minutes = baselineMinutes + swapMinutes.reduce((s, x) => s + x.minutes, 0) + oneRole.reduce((s, r) => s + r.minutes, 0);
  return {
    commit: loaded.commit, definitions: loaded.definitions, cases, roles, noStart: roles.filter((r) => !oneRole.some((o) => o.role === r)),
    oneRole, swaps: swapMinutes, baselineCases: baselineCases.map((c) => c.id), baselineMinutes, minutes, base,
  };
}

/** A start's first `trials` saved trials at its current hash. */
const sideOf = (trials: RoleTrial[], start: { id: string; hash: string }, count: number): StartSide => {
  const own = trials.filter((t) => t.start === start.id && t.startHash === start.hash).sort((a, b) => a.trial - b.trial).slice(0, count);
  return { trials: own.length, passes: own.filter((t) => t.passed).length, costUsd: own.reduce((t, r) => t + r.costUsd, 0), durationMs: own.reduce((t, r) => t + r.durationMs, 0) };
};

export async function runRoleBench(options: RoleBenchOptions): Promise<RoleReport> {
  const { suite, data } = options;
  const plan = await planRoleBench(options);
  const cap = options.stopAtUsd ?? suite.capUsd;
  let spent = 0;
  let stopped = false;
  const room = () => cap - spent;
  /** Whether a stage with work still to do may start: once the cap is spent nothing that is missing begins. */
  const mayStart = (hasWork: boolean) => {
    if (!hasWork || stopped) return false;
    if (room() <= 0) { stopped = true; return false; }
    return true;
  };
  const run = async (models: ModelOverrides, caseIds: string[]) => {
    const key = variantKey(plan.commit, models);
    const chosen = plan.cases.filter((c) => caseIds.includes(c.id));
    const have = counted(await savedResults(data), chosen, key, suite.trials);
    if (!mayStart(chosen.some((c) => have.filter((r) => r.case === c.id).length < suite.trials))) return;
    await runBench({
      factory: options.factory, data, ...(options.scratch && { scratch: options.scratch }), trials: suite.trials, fill: true, definitions: plan.commit, ...(options.versions && { versions: options.versions }), models, cases: caseIds, agent: options.agent,
      ...(options.executor && { executor: options.executor }), ...(options.warn && { warn: options.warn }), stopAtUsd: room(),
      onStop: () => { stopped = true; },
      onHalt: () => { stopped = true; },
      onTrial: (r) => { spent += r.costUsd; options.onTrial?.(r); },
      onVoid: (v) => { spent += v.costUsd; },
    });
  };

  // One role alone, on each model, from its fixed starts: the cheapest runs go first so the cap cuts the dearest.
  for (const r of plan.oneRole) {
    for (const m of r.models) {
      if (!mayStart(m.starts.some((s) => s.missing > 0))) continue;
      const ran = await runRole({
        factory: options.factory, data, ...(options.scratch && { scratch: options.scratch }), role: r.role, model: m.model, definitions: plan.commit, ...(options.versions && { versions: options.versions }), trials: suite.trials, agent: options.agent,
        ...(options.executor && { executor: options.executor }), ...(options.warn && { warn: options.warn }), stopAtUsd: room(),
        onTrial: (t) => { spent += t.costUsd; options.onRoleTrial?.(t); },
        onVoid: (v) => { spent += v.costUsd; options.onRoleVoid?.(v); },
      });
      // A void whose fault is the service's would meet every later trial too; a role not fully measured keeps its model.
      if (ran.stopped || ran.halted) stopped = true;
    }
  }

  // The labelled faults, for the role the set scores.
  let scores: { baseline: Score; swapped: Score; complete: boolean } | null = null;
  if (plan.roles.includes(suite.faultSetRole)) {
    const set = loadReviewSet(reviewSetDir(options.factory));
    const models = [suite.baseline, suite.swapTo];
    const input = { data, commit: plan.commit, items: set.items, models, trials: suite.trials };
    if (mayStart((await pendingReviews(input)).length > 0)) {
      const reviewed = await runReviewBench({
        ...input, definitions: plan.definitions, stopAtUsd: room(),
        ...(options.ask && { ask: options.ask }), ...(options.onReview && { onReview: options.onReview }),
      });
      spent += reviewed.ran.reduce((s, t) => s + t.costUsd, 0);
      // Failed reviews are void and leave the labelled set short: the reviewer keeps its model, and the report is still written.
      if (reviewed.stopped || reviewed.halted) stopped = true;
    }
    const [a, b] = await Promise.all(models.map(async (m) => scoreModel(m, set.items, await savedReviews(data, plan.commit, m))));
    scores = { baseline: a!, swapped: b!, complete: set.items.length > 0 && (await pendingReviews(input)).length === 0 };
  }

  // The rounds of whole-run swaps, beside the one-role scores.
  await run(plan.base, plan.baselineCases);
  for (const s of plan.swaps) await run(s.overrides, s.cases);
  if (stopped) options.onStop?.(spent, cap);

  const results = await savedResults(data);
  const baseKey = variantKey(plan.commit, plan.base);
  const wholeRun = (overrides: ModelOverrides, ids: string[]) => {
    const key = variantKey(plan.commit, overrides);
    const chosen = plan.cases.filter((c) => ids.includes(c.id));
    const a = counted(results, chosen, baseKey, suite.trials);
    const b = counted(results, chosen, key, suite.trials);
    const both = ids.filter((id) => a.some((r) => r.case === id) && b.some((r) => r.case === id));
    if (!both.length) return [];
    return compareBench([...a, ...b].filter((r) => both.includes(r.case)), baseKey, key).cases.map((c) => ({ id: c.case, baseline: c.a, swapped: c.b }));
  };
  const saved = new Map<string, RoleTrial[]>();
  const trialsOf = async (role: string, model: string) => {
    const key = `${role}=${model}`;
    if (!saved.has(key)) saved.set(key, await savedRoleTrials(data, plan.commit, role, model));
    return saved.get(key)!;
  };

  const startsOf = await loadStarts(plan.cases);
  const outcomes: RoleOutcome[] = [];
  for (const role of plan.roles) {
    const own = startsOf.filter((s) => s.role === role);
    const faults = role === suite.faultSetRole ? scores : null;
    let oneRole: OneRoleVerdict | null = null;
    if (own.length || faults) {
      const [a, b] = [await trialsOf(role, suite.baseline), await trialsOf(role, suite.swapTo)];
      const startScores: StartScore[] = own.map((s) => ({ start: s.id, baseline: sideOf(a, s, suite.trials), swapped: sideOf(b, s, suite.trials) }));
      oneRole = decideOneRole({ role, baseline: suite.baseline, trials: suite.trials, starts: startScores, faults });
    }
    const swap = plan.swaps.find((s) => s.role === role)!;
    const rounds = decide({ round: swap.round, role, suite, cases: wholeRun(swap.overrides, swap.cases), faults });
    const why = oneRole ? [...oneRole.why, `whole runs say ${rounds.verdict}: ${rounds.why.join("; ")}`] : [...rounds.why];
    outcomes.push({ role, verdict: (oneRole ?? rounds).verdict, basis: oneRole ? "one-role" : "rounds", why, oneRole, rounds });
  }

  const report: RoleReport = {
    definitions: plan.commit, suite: { baseline: suite.baseline, swapTo: suite.swapTo, trials: suite.trials }, at: new Date().toISOString(), verdicts: outcomes,
  };
  // A run of one round keeps the other rounds' verdicts already saved.
  const before = await savedRoleReport(data, plan.commit);
  const kept = (before?.verdicts ?? []).filter((v) => !outcomes.some((n) => n.role === v.role));
  const order = suite.rounds.flatMap((r) => r.roles);
  report.verdicts = [...kept, ...outcomes].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  await mkdir(rolesDir(data), { recursive: true });
  await writeFile(join(rolesDir(data), `${plan.commit}.json`), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

/** What `convey bench roles` prints without --yes. */
export function formatRolePlan(plan: Awaited<ReturnType<typeof planRoleBench>>, suite: RoleSuite, capUsd: number): string {
  const toRun = (r: (typeof plan.oneRole)[number]) => r.models.reduce((t, m) => t + m.starts.reduce((n, s) => n + s.missing, 0), 0);
  return [
    `definitions ${shortVersion(plan.commit)}; baseline ${suite.baseline}, swaps to ${suite.swapTo}, ${suite.trials} trials a start; each role alone on the one-role harness, and the rounds of whole-run swaps beside them`,
    ...plan.oneRole.map((r) => `${r.role.padEnd(12)} ${r.starts.length} start${r.starts.length === 1 ? "" : "s"}, ${toRun(r)} trials to run, up to ${r.minutes} agent minutes`),
    ...plan.noStart.map((r) => `${r.padEnd(12)} no start yet, measured by its whole-run round`),
    `rounds baseline: ${plan.baselineCases.length} cases, up to ${plan.baselineMinutes} agent minutes still missing`,
    ...plan.swaps.map((s) => `round ${s.round} ${s.role.padEnd(12)} ${s.cases.length} cases, up to ${s.minutes} agent minutes still missing${s.cases.length ? "" : " (no case reaches it)"}`),
    `Most it could take: ${plan.minutes} agent minutes, plus the reviewer's labelled faults. Spend stops at $${capUsd}. Saved trials are reused, so a rerun costs less.`,
    "Nothing ran. Run again with --yes to start.",
  ].join("\n");
}

const usd = (v: number | null) => (v === null ? "-" : `$${v.toFixed(2)}`);
const secs = (v: number | null) => (v === null ? "-" : `${v.toFixed(0)}s`);

export function formatRoleReport(report: RoleReport): string {
  const lines = [`definitions ${shortVersion(report.definitions)}; baseline ${report.suite.baseline}, swapped to ${report.suite.swapTo}, ${report.suite.trials} trials; one-role scores with the rounds of whole runs beside them`, ""];
  for (const v of report.verdicts) {
    lines.push(`${v.role.padEnd(12)} ${v.verdict.toUpperCase()}  (from ${v.basis === "one-role" ? "the one-role scores" : "the whole-run round; no start measures it yet"})`);
    if (v.oneRole?.baseline && v.oneRole.swapped) {
      const side = (t: NonNullable<OneRoleVerdict["baseline"]>) => `${t.passes}/${t.trials} passed, ${usd(t.costUsd)} a trial, ${secs(t.seconds)}`;
      lines.push(`    baseline  ${side(v.oneRole.baseline)}`, `    swapped   ${side(v.oneRole.swapped)}`);
    }
    if (v.rounds.baseline && v.rounds.swapped) {
      const side = (t: RoleTotals) => `${t.passes}/${t.trials} passed, ${t.reworkRounds === null ? "-" : t.reworkRounds.toFixed(1)} rework rounds, ${usd(t.costUsd)} a ticket, ${secs(t.seconds)}`;
      lines.push(`    whole runs, round ${v.rounds.round}: baseline ${side(v.rounds.baseline)}; swapped ${side(v.rounds.swapped)}`);
    }
    lines.push(...v.why.map((w) => `    ${w}`));
  }
  return lines.join("\n");
}
