// `foundry bench roles`: the replayable role benchmark. A committed suite names the all-Opus baseline, the roles in rounds,
// the trials, the margin and the spend cap. Each role is scored alone with the one-role harness: its starts run on the
// baseline model and on the swapped one, and the reviewer's reviews of the labelled faults are scored too. What `wholeRun`
// says is then added: "both" also runs the rounds of whole-run swaps and sets their verdicts beside the one-role scores,
// "replace" runs one whole-run check of the switched mix against all-Opus instead, "harness-only" runs neither.
// Everything saved is reused, so a rerun after a change pays only for what changed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadDefinitions, MODEL_ID, type AgentBackend, type Definitions, type Executor } from "@foundry/kernel";
import type { BenchCase } from "./cases.ts";
import { loadCases } from "./cases.ts";
import { compareBench, type Side } from "./compare.ts";
import { caseWorkflow, ceiling } from "./cost.ts";
import { rolesOf, variantKey, withModels, type ModelOverrides } from "./models.ts";
import { runBench, savedResults, type TrialResult } from "./run.ts";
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
  /**
   * What runs beside the one-role scores: "both" the rounds of whole-run swaps, "replace" one whole-run check of the
   * switched mix against all-Opus instead of the rounds, "harness-only" neither.
   */
  wholeRun: "both" | "replace" | "harness-only";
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
  if (!["both", "replace", "harness-only"].includes(suite.wholeRun)) throw new Error(`the suite's wholeRun must be "both", "replace" or "harness-only"`);
  if (!Number.isInteger(suite.trials) || suite.trials < 1) throw new Error("the suite's trials must be 1 or more");
  if (!(suite.capUsd > 0)) throw new Error("the suite's capUsd must be above 0");
  return suite;
}

export const suitePath = (root: string) => join(root, "factory", "bench", "roles.ts");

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
  faults?: { baseline: Score; swapped: Score } | null;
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
  if (missed.length) { ok = false; why.push(`missed ${missed.length} fault${missed.length === 1 ? "" : "s"} ${suite.baseline} caught: ${missed.join(", ")}`); }
  if (baseline && swapped && baseline.costUsd !== null && swapped.costUsd !== null && swapped.costUsd >= baseline.costUsd) { ok = false; why.push(`not cheaper: $${swapped.costUsd.toFixed(4)} a ticket against $${baseline.costUsd.toFixed(4)}`); }
  if (ok) why.push(`holds the margin on ${measured.length} case${measured.length === 1 ? "" : "s"}${faults ? " and the fault set" : ""}`);
  return { round, role, verdict: ok ? "switch" : "keep", why, baseline, swapped, missedFaults: missed };
}

/** What one role's verdict rests on: its one-role scores, else its round's whole-run swap, else nothing was measured. */
export interface RoleOutcome {
  role: string;
  verdict: "switch" | "keep";
  basis: "one-role" | "rounds" | "none";
  /** In plain words: why, then what the whole runs said beside it. */
  why: string[];
  oneRole: OneRoleVerdict | null;
  rounds: RoleVerdict | null;
}

/** The whole-run check of the switched roles together against all-Opus, run when `wholeRun` is "replace". */
export interface MixCheck {
  roles: string[];
  cases: string[];
  /** Null when the check did not finish, for the spend cap or a case with no result on both sides. */
  holds: boolean | null;
  why: string[];
  baseline: RoleTotals | null;
  mixed: RoleTotals | null;
}

export interface RoleReport {
  definitions: string;
  suite: { baseline: string; swapTo: string; trials: number; wholeRun: RoleSuite["wholeRun"] };
  at: string;
  verdicts: RoleOutcome[];
  mix: MixCheck | null;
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
  suite: RoleSuite;
  definitions?: string;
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

/** What a run would do, without running: each role's one-role trials still to run, the whole runs the suite asks for, and the most agent minutes they could take. */
export async function planRoleBench(options: Pick<RoleBenchOptions, "factory" | "data" | "suite" | "definitions" | "round">) {
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  if (!loaded.commit) throw new Error("a role bench needs definitions at a commit; the results are kept under it");
  const { suite } = options;
  const cases = await loadCases(options.factory);
  const roles = suiteRoles(loaded.definitions, suite, options.round);
  const swaps = suite.wholeRun === "both" ? planSwaps(loaded.definitions, cases, suite, options.round) : [];
  const base = baselineOverrides(loaded.definitions, suite);
  const baselineCases = cases.filter((c) => swaps.some((s) => s.cases.includes(c.id)));
  const baselineMinutes = baselineCases.length ? ceiling(withModels(loaded.definitions, base), baselineCases, suite.trials).minutes : 0;
  const swapMinutes = swaps.map((s) => ({ ...s, minutes: ceiling(loaded.definitions, cases.filter((c) => s.cases.includes(c.id)), suite.trials).minutes }));
  const starts = await loadStarts(cases);
  const oneRole: { role: string; starts: string[]; models: { model: string; starts: { id: string; missing: number; minutes: number }[]; minutes: number }[]; minutes: number }[] = [];
  for (const role of roles) {
    const own = starts.filter((s) => s.role === role);
    if (!own.length) continue;
    const models = [];
    for (const model of [suite.baseline, suite.swapTo]) {
      const plan = await planRole({ factory: options.factory, data: options.data, role, model, definitions: loaded.commit, trials: suite.trials });
      models.push({ model, starts: plan.starts, minutes: plan.minutes });
    }
    oneRole.push({ role, starts: own.map((s) => s.id), models, minutes: models.reduce((t, m) => t + m.minutes, 0) });
  }
  // The mix is known only once the verdicts are, so the preview gives its most: every case that reaches a scored role, on both sides.
  const mixCases = suite.wholeRun === "replace" ? cases.filter((c) => rolesReached(loaded.definitions, c).some((r) => roles.includes(r))) : [];
  const mixMinutes = mixCases.length ? ceiling(withModels(loaded.definitions, base), mixCases, suite.trials).minutes + ceiling(loaded.definitions, mixCases, suite.trials).minutes : 0;
  const minutes = baselineMinutes + swapMinutes.reduce((s, x) => s + x.minutes, 0) + oneRole.reduce((s, r) => s + r.minutes, 0) + mixMinutes;
  return {
    commit: loaded.commit, definitions: loaded.definitions, cases, roles, noStart: roles.filter((r) => !oneRole.some((o) => o.role === r)),
    oneRole, swaps: swapMinutes, baselineCases: baselineCases.map((c) => c.id), baselineMinutes, mix: { cases: mixCases.map((c) => c.id), minutes: mixMinutes }, minutes, base,
  };
}

const sideOf = (trials: RoleTrial[], start: { id: string; hash: string }): StartSide => {
  const own = trials.filter((t) => t.start === start.id && t.startHash === start.hash);
  return { trials: own.length, passes: own.filter((t) => t.passed).length, costUsd: own.reduce((t, r) => t + r.costUsd, 0), durationMs: own.reduce((t, r) => t + r.durationMs, 0) };
};

export async function runRoleBench(options: RoleBenchOptions): Promise<RoleReport> {
  const { suite, data } = options;
  const plan = await planRoleBench(options);
  const cap = options.stopAtUsd ?? suite.capUsd;
  let spent = 0;
  let stopped = false;
  const room = () => cap - spent;
  const run = async (models: ModelOverrides, caseIds: string[]) => {
    if (!caseIds.length || stopped) return;
    await runBench({
      factory: options.factory, data, trials: suite.trials, definitions: plan.commit, models, cases: caseIds, agent: options.agent,
      ...(options.executor && { executor: options.executor }), ...(options.warn && { warn: options.warn }), stopAtUsd: Math.max(room(), 0.000001),
      onStop: () => { stopped = true; },
      onTrial: (r) => { spent += r.costUsd; options.onTrial?.(r); },
    });
  };

  // One role alone, on each model, from its fixed starts: the cheapest runs go first so the cap cuts the dearest.
  for (const r of plan.oneRole) {
    for (const m of r.models) {
      if (stopped) break;
      const ran = await runRole({
        factory: options.factory, data, role: r.role, model: m.model, definitions: plan.commit, trials: suite.trials, agent: options.agent,
        ...(options.executor && { executor: options.executor }), ...(options.warn && { warn: options.warn }), stopAtUsd: Math.max(room(), 0.000001),
        onTrial: (t) => { spent += t.costUsd; options.onRoleTrial?.(t); },
        onVoid: (v) => { spent += v.costUsd; options.onRoleVoid?.(v); },
      });
      // A void whose fault is the service's would meet every later trial too; a role not fully measured keeps its model.
      if (ran.stopped || ran.halted) stopped = true;
    }
  }

  // The labelled faults, for the role the set scores.
  let scores: { baseline: Score; swapped: Score } | null = null;
  if (plan.roles.includes(suite.faultSetRole)) {
    const set = loadReviewSet(reviewSetDir(options.factory));
    const models = [suite.baseline, suite.swapTo];
    const input = { data, commit: plan.commit, items: set.items, models, trials: suite.trials };
    if ((await pendingReviews(input)).length && !stopped) {
      const reviewed = await runReviewBench({
        ...input, definitions: plan.definitions, stopAtUsd: Math.max(room(), 0.000001),
        ...(options.ask && { ask: options.ask }), ...(options.onReview && { onReview: options.onReview }),
      });
      spent += reviewed.ran.reduce((s, t) => s + t.costUsd, 0);
      if (reviewed.stopped) stopped = true;
    }
    const [a, b] = await Promise.all(models.map(async (m) => scoreModel(m, set.items, await savedReviews(data, plan.commit, m))));
    scores = { baseline: a!, swapped: b! };
  }

  // The rounds of whole-run swaps, when the suite keeps them beside the one-role scores.
  await run(plan.base, plan.baselineCases);
  for (const s of plan.swaps) await run(s.overrides, s.cases);

  const baseKey = variantKey(plan.commit, plan.base);
  // Read when asked: the mix check runs after the verdicts it depends on.
  const wholeRun = async (overrides: ModelOverrides, ids: string[]) => {
    const results = await savedResults(data);
    const key = variantKey(plan.commit, overrides);
    const has = (k: string, id: string) => results.some((r) => variantKey(r.definitions, r.overrides ?? {}) === k && r.case === id);
    const both = ids.filter((id) => has(baseKey, id) && has(key, id));
    if (!both.length) return [];
    return compareBench(results.filter((r) => both.includes(r.case)), baseKey, key).cases.map((c) => ({ id: c.case, baseline: c.a, swapped: c.b }));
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
      const startScores: StartScore[] = own.map((s) => ({ start: s.id, baseline: sideOf(a, s), swapped: sideOf(b, s) }));
      oneRole = decideOneRole({ role, baseline: suite.baseline, trials: suite.trials, starts: startScores, faults });
    }
    const swap = plan.swaps.find((s) => s.role === role);
    const rounds = swap ? decide({ round: swap.round, role, suite, cases: await wholeRun(swap.overrides, swap.cases), faults: role === suite.faultSetRole ? scores : null }) : null;
    const basis = oneRole ? "one-role" : rounds ? "rounds" : "none";
    const verdict = oneRole?.verdict ?? rounds?.verdict ?? "keep";
    const why = oneRole ? [...oneRole.why] : rounds ? [...rounds.why] : ["no start and no whole-run case measures this role; nothing measured"];
    if (oneRole && rounds) why.push(`whole runs say ${rounds.verdict}: ${rounds.why.join("; ")}`);
    outcomes.push({ role, verdict, basis, why, oneRole, rounds });
  }

  // "replace": one whole-run check of the switched mix against all-Opus.
  let mix: MixCheck | null = null;
  if (suite.wholeRun === "replace") {
    const switched = outcomes.filter((o) => o.verdict === "switch").map((o) => o.role);
    if (switched.length) {
      const ids = plan.cases.filter((c) => rolesReached(plan.definitions, c).some((r) => switched.includes(r))).map((c) => c.id);
      const overrides: ModelOverrides = { ...plan.base, ...Object.fromEntries(switched.map((r) => [r, suite.swapTo])) };
      await run(plan.base, ids);
      await run(overrides, ids);
      const cases = await wholeRun(overrides, ids);
      const verdict = decide({ round: 0, role: "mix", suite, cases });
      const complete = cases.length === ids.length;
      mix = { roles: switched, cases: ids, holds: complete ? verdict.verdict === "switch" : null, why: complete ? verdict.why : ["not every case has results on both sides; the mix is not measured", ...verdict.why], baseline: verdict.baseline, mixed: verdict.swapped };
    }
  }
  if (stopped) options.onStop?.(spent, cap);

  const report: RoleReport = {
    definitions: plan.commit, suite: { baseline: suite.baseline, swapTo: suite.swapTo, trials: suite.trials, wholeRun: suite.wholeRun },
    at: new Date().toISOString(), verdicts: outcomes, mix,
  };
  // A run of one round keeps the other rounds' verdicts already saved.
  const before = await savedRoleReport(data, plan.commit);
  const kept = (before?.verdicts ?? []).filter((v) => !outcomes.some((n) => n.role === v.role));
  const order = suite.rounds.flatMap((r) => r.roles);
  report.verdicts = [...kept, ...outcomes].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  if (!mix && before?.mix) report.mix = before.mix;
  await mkdir(rolesDir(data), { recursive: true });
  await writeFile(join(rolesDir(data), `${plan.commit}.json`), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

/** What `foundry bench roles` prints without --yes. */
export function formatRolePlan(plan: Awaited<ReturnType<typeof planRoleBench>>, suite: RoleSuite, capUsd: number): string {
  const whole = suite.wholeRun === "both" ? "the rounds of whole-run swaps beside them" : suite.wholeRun === "replace" ? "one whole-run check of the switched mix instead of the rounds" : "no whole runs";
  const toRun = (r: (typeof plan.oneRole)[number]) => r.models.reduce((t, m) => t + m.starts.reduce((n, s) => n + s.missing, 0), 0);
  return [
    `definitions ${plan.commit.slice(0, 12)}; baseline ${suite.baseline}, swaps to ${suite.swapTo}, ${suite.trials} trials a start; each role alone on the one-role harness, and ${whole}`,
    ...plan.oneRole.map((r) => `${r.role.padEnd(12)} ${r.starts.length} start${r.starts.length === 1 ? "" : "s"}, ${toRun(r)} trials to run, up to ${r.minutes} agent minutes`),
    ...plan.noStart.map((r) => `${r.padEnd(12)} no start yet${plan.swaps.some((s) => s.role === r) ? ", measured by its whole-run round" : ", kept on its model"}`),
    ...(suite.wholeRun === "both" ? [`rounds baseline: ${plan.baselineCases.length} cases, up to ${plan.baselineMinutes} agent minutes`, ...plan.swaps.map((s) => `round ${s.round} ${s.role.padEnd(12)} ${s.cases.length} cases, up to ${s.minutes} agent minutes${s.cases.length ? "" : " (no case reaches it)"}`)] : []),
    ...(suite.wholeRun === "replace" ? [`the mix check: up to ${plan.mix.cases.length} cases on both sides, up to ${plan.mix.minutes} agent minutes`] : []),
    `Most it could take: ${plan.minutes} agent minutes, plus the reviewer's labelled faults. Spend stops at $${capUsd}. Saved trials are reused, so a rerun costs less.`,
    "Nothing ran. Run again with --yes to start.",
  ].join("\n");
}

const usd = (v: number | null) => (v === null ? "-" : `$${v.toFixed(2)}`);
const secs = (v: number | null) => (v === null ? "-" : `${v.toFixed(0)}s`);

export function formatRoleReport(report: RoleReport): string {
  const lines = [`definitions ${report.definitions.slice(0, 12)}; baseline ${report.suite.baseline}, swapped to ${report.suite.swapTo}, ${report.suite.trials} trials, whole runs: ${report.suite.wholeRun}`, ""];
  for (const v of report.verdicts) {
    lines.push(`${v.role.padEnd(12)} ${v.verdict.toUpperCase()}  (from ${v.basis === "one-role" ? "the one-role scores" : v.basis === "rounds" ? "the whole-run round" : "nothing measured"})`);
    if (v.oneRole?.baseline && v.oneRole.swapped) {
      const side = (t: NonNullable<OneRoleVerdict["baseline"]>) => `${t.passes}/${t.trials} passed, ${usd(t.costUsd)} a trial, ${secs(t.seconds)}`;
      lines.push(`    baseline  ${side(v.oneRole.baseline)}`, `    swapped   ${side(v.oneRole.swapped)}`);
    }
    if (v.rounds?.baseline && v.rounds.swapped) {
      const side = (t: RoleTotals) => `${t.passes}/${t.trials} passed, ${t.reworkRounds === null ? "-" : t.reworkRounds.toFixed(1)} rework rounds, ${usd(t.costUsd)} a ticket, ${secs(t.seconds)}`;
      lines.push(`    whole runs, round ${v.rounds.round}: baseline ${side(v.rounds.baseline)}; swapped ${side(v.rounds.swapped)}`);
    }
    lines.push(...v.why.map((w) => `    ${w}`));
  }
  if (report.mix) {
    const m = report.mix;
    lines.push("", `the switched mix (${m.roles.join(", ")}) against all-${report.suite.baseline} on ${m.cases.length} cases: ${m.holds === null ? "NOT MEASURED" : m.holds ? "HOLDS" : "DOES NOT HOLD, keep the models until it is looked at"}`, ...m.why.map((w) => `    ${w}`));
  }
  return lines.join("\n");
}
