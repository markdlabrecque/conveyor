// `foundry bench roles`: the replayable role benchmark. A committed suite names the all-Opus baseline, the rounds of role
// swaps, the trials, the margin and the spend cap. Each role is swapped alone, so each gets its own verdict: the cases
// that reach the role run on the baseline and with the role's model swapped, and a verdict role's reviews of the labelled
// faults are scored too. Everything saved is reused, so a rerun after a change pays only for what changed.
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
import { pendingReviews, runReviewBench, savedReviews, type ReviewBenchOptions } from "./review/run.ts";
import { scoreModel, type Score } from "./review/score.ts";
import { loadReviewSet, reviewSetDir } from "./review/set.ts";

export interface RoleSuite {
  /** The model every role runs on in the baseline. */
  baseline: string;
  /** The model each role is swapped to. */
  swapTo: string;
  /** The roles swapped in each round, cheapest-to-test first. Each role is swapped on its own. */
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

/** The faults the baseline model caught at least once that the swapped model never caught. */
export function missedFaults(baseline: Score, swapped: Score): string[] {
  return baseline.faults.filter((f) => f.caught > 0 && !swapped.faults.some((g) => g.fault === f.fault && g.caught > 0)).map((f) => f.fault);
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

export interface RoleReport {
  definitions: string;
  suite: { baseline: string; swapTo: string; trials: number };
  at: string;
  verdicts: RoleVerdict[];
}

export const rolesDir = (data: string) => join(data, "roles");
export const savedRoleReport = async (data: string, commit: string): Promise<RoleReport | null> => {
  const file = join(rolesDir(data), `${commit}.json`);
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
};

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
  onReview?: ReviewBenchOptions["onReview"];
  onStop?: (spentUsd: number, capUsd: number) => void;
}

/** What a run would do, without running: the swaps and the most agent minutes it could take. */
export async function planRoleBench(options: Pick<RoleBenchOptions, "factory" | "data" | "suite" | "definitions" | "round">) {
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  if (!loaded.commit) throw new Error("a role bench needs definitions at a commit; the results are kept under it");
  const cases = await loadCases(options.factory);
  const swaps = planSwaps(loaded.definitions, cases, options.suite, options.round);
  const base = baselineOverrides(loaded.definitions, options.suite);
  const baselineCases = cases.filter((c) => swaps.some((s) => s.cases.includes(c.id)));
  const baselineMinutes = ceiling(withModels(loaded.definitions, base), baselineCases, options.suite.trials).minutes;
  const swapMinutes = swaps.map((s) => ({ ...s, minutes: ceiling(loaded.definitions, cases.filter((c) => s.cases.includes(c.id)), options.suite.trials).minutes }));
  return { commit: loaded.commit, definitions: loaded.definitions, cases, swaps: swapMinutes, baselineCases: baselineCases.map((c) => c.id), baselineMinutes, minutes: baselineMinutes + swapMinutes.reduce((s, x) => s + x.minutes, 0), base };
}

export async function runRoleBench(options: RoleBenchOptions): Promise<RoleReport> {
  const { suite, data } = options;
  const plan = await planRoleBench(options);
  const cap = options.stopAtUsd ?? suite.capUsd;
  let spent = 0;
  let stopped = false;
  const room = () => cap - spent;
  const run = async (models: ModelOverrides, caseIds: string[]) => {
    if (!caseIds.length || stopped) return;
    const ran = await runBench({
      factory: options.factory, data, trials: suite.trials, definitions: plan.commit, models, cases: caseIds, agent: options.agent,
      ...(options.executor && { executor: options.executor }), ...(options.warn && { warn: options.warn }), stopAtUsd: Math.max(room(), 0.000001),
      onStop: () => { stopped = true; },
      onTrial: (r) => { spent += r.costUsd; options.onTrial?.(r); },
    });
    void ran;
  };
  await run(plan.base, plan.baselineCases);
  for (const s of plan.swaps) await run(s.overrides, s.cases);

  // The labelled faults, for the role the set scores, when a round swaps it.
  const faultRole = plan.swaps.find((s) => s.role === suite.faultSetRole);
  let scores: { baseline: Score; swapped: Score } | null = null;
  if (faultRole) {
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
  if (stopped) options.onStop?.(spent, cap);

  const results = await savedResults(data);
  const verdicts: RoleVerdict[] = [];
  for (const s of plan.swaps) {
    const swapKey = variantKey(plan.commit, s.overrides);
    const baseKey = variantKey(plan.commit, plan.base);
    const has = (key: string, id: string) => results.some((r) => variantKey(r.definitions, r.overrides ?? {}) === key && r.case === id);
    const ids = s.cases.filter((id) => has(baseKey, id) && has(swapKey, id));
    let cases: { id: string; baseline: Side; swapped: Side }[] = [];
    if (ids.length) {
      const comparison = compareBench(results.filter((r) => ids.includes(r.case)), baseKey, swapKey);
      cases = comparison.cases.map((c) => ({ id: c.case, baseline: c.a, swapped: c.b }));
    }
    verdicts.push(decide({ round: s.round, role: s.role, suite, cases, faults: s.role === suite.faultSetRole ? scores : null }));
  }
  const report: RoleReport = { definitions: plan.commit, suite: { baseline: suite.baseline, swapTo: suite.swapTo, trials: suite.trials }, at: new Date().toISOString(), verdicts };
  // A run of one round keeps the other rounds' verdicts already saved.
  const before = await savedRoleReport(data, plan.commit);
  const kept = (before?.verdicts ?? []).filter((v) => !verdicts.some((n) => n.role === v.role));
  report.verdicts = [...kept, ...verdicts].sort((a, b) => a.round - b.round || a.role.localeCompare(b.role));
  await mkdir(rolesDir(data), { recursive: true });
  await writeFile(join(rolesDir(data), `${plan.commit}.json`), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

const usd = (v: number | null) => (v === null ? "-" : `$${v.toFixed(2)}`);

export function formatRoleReport(report: RoleReport): string {
  const lines = [`definitions ${report.definitions.slice(0, 12)}; baseline ${report.suite.baseline}, swapped to ${report.suite.swapTo}, ${report.suite.trials} trials`, ""];
  for (const v of report.verdicts) {
    const side = (t: RoleTotals | null) => (t ? `${t.passes}/${t.trials} passed, ${t.reworkRounds === null ? "-" : t.reworkRounds.toFixed(1)} rework rounds, ${usd(t.costUsd)}, ${t.seconds === null ? "-" : `${t.seconds.toFixed(0)}s`}` : "no results");
    lines.push(`round ${v.round}  ${v.role.padEnd(12)} ${v.verdict.toUpperCase()}`, `    baseline  ${side(v.baseline)}`, `    swapped   ${side(v.swapped)}`, ...v.why.map((w) => `    ${w}`));
  }
  return lines.join("\n");
}
