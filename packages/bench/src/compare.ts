// Two variants, case by case: a definitions commit, with or without models swapped in for some agents. It reports counts and says how many
// trials stand behind them; it never calls a difference an improvement.
import { variantKey, type ModelOverrides } from "./models.ts";
import type { Rounds, TrialResult } from "./run.ts";

export interface Side {
  trials: number;
  passes: number;
  allPassed: boolean;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  fixRounds: number | null;
  /** Mean cost of each step per trial; a step a trial never ran counts as 0. Null when no trial recorded its steps. */
  stepCostUsd: { [step: string]: number } | null;
  /** Mean runs per trial of the steps that redo work. Null when no trial recorded them. */
  rounds: Rounds | null;
  /** Trials that ended needing a person. */
  escalations: number;
}

export interface CaseComparison {
  case: string;
  a: Side;
  b: Side;
  /** The pass counts or the pass-all result differ. */
  changed: boolean;
  /** The trial counts differ, or the case itself was edited between the two. */
  notes: string[];
}

export interface Comparison {
  a: string;
  b: string;
  /** The models swapped in for each side; empty for a plain commit. */
  overridesA: ModelOverrides;
  overridesB: ModelOverrides;
  trialsA: number;
  trialsB: number;
  cases: CaseComparison[];
  changed: string[];
  summary: string;
}

const mean = (rs: TrialResult[], pick: (r: TrialResult) => number) => (rs.length ? rs.reduce((s, r) => s + pick(r), 0) / rs.length : null);

function stepCosts(rs: TrialResult[]): Side["stepCostUsd"] {
  const known = rs.filter((r) => r.stepCostUsd);
  if (!known.length) return null;
  const steps = [...new Set(known.flatMap((r) => Object.keys(r.stepCostUsd!)))].sort();
  return Object.fromEntries(steps.map((s) => [s, known.reduce((t, r) => t + (r.stepCostUsd![s] ?? 0), 0) / known.length]));
}

function roundsOf(rs: TrialResult[]): Side["rounds"] {
  const known = rs.filter((r) => r.rounds);
  if (!known.length) return null;
  const m = (k: keyof Rounds) => known.reduce((t, r) => t + r.rounds![k], 0) / known.length;
  return { fix: m("fix"), rework: m("rework"), replan: m("replan") };
}

function side(rs: TrialResult[]): Side {
  const passes = rs.filter((r) => r.passed).length;
  return {
    trials: rs.length, passes, allPassed: rs.length > 0 && passes === rs.length,
    costUsd: mean(rs, (r) => r.costUsd), inputTokens: mean(rs, (r) => r.inputTokens), outputTokens: mean(rs, (r) => r.outputTokens),
    durationMs: mean(rs, (r) => r.durationMs), fixRounds: mean(rs, (r) => r.fixRounds),
    stepCostUsd: stepCosts(rs), rounds: roundsOf(rs), escalations: rs.filter((r) => r.state === "needs_person").length,
  };
}

const overridesOf = (r: TrialResult): ModelOverrides => r.overrides ?? {};

/** A variant as `--model` would give it: a commit prefix, then `+<role>=<model>` for each swap. */
export function parseVariant(name: string): { prefix: string; overrides: ModelOverrides } {
  const [prefix = "", ...swaps] = name.split("+");
  const overrides: ModelOverrides = {};
  for (const swap of swaps) {
    const at = swap.indexOf("=");
    if (at < 1 || at === swap.length - 1) throw new Error(`"${swap}" in "${name}" is not <role>=<model>`);
    overrides[swap.slice(0, at)] = swap.slice(at + 1);
  }
  return { prefix, overrides };
}

/** A variant given by a unique commit prefix and its swaps, among those with results: the full commit and its swaps. */
export function resolveVariant(results: TrialResult[], name: string): { commit: string; overrides: ModelOverrides } {
  const { prefix, overrides } = parseVariant(name);
  const wanted = variantKey("", overrides);
  const inVariant = results.filter((r) => variantKey("", overridesOf(r)) === wanted);
  const found = [...new Set(inVariant.map((r) => r.definitions))].filter((c) => c.startsWith(prefix));
  if (found.length > 1) throw new Error(`"${prefix}" names more than one commit with results`);
  if (!found.length) {
    const swaps = Object.entries(overrides).map(([r, m]) => ` +${r}=${m}`).join("");
    const flags = Object.entries(overrides).map(([r, m]) => ` --model ${r}=${m}`).join("");
    throw new Error(`no bench results at definitions commit "${prefix}"${swaps ? ` with models${swaps}` : ""}; run foundry bench run --definitions ${prefix}${flags}`);
  }
  return { commit: found[0]!, overrides };
}

/** A commit given by any unique prefix, among the commits that have results. */
export function resolveCommit(results: TrialResult[], prefix: string): string {
  return resolveVariant(results, prefix).commit;
}

export function compareBench(results: TrialResult[], a: string, b: string): Comparison {
  const [va, vb] = [resolveVariant(results, a), resolveVariant(results, b)];
  const [first, second] = [va.commit, vb.commit];
  if (variantKey(first, va.overrides) === variantKey(second, vb.overrides)) throw new Error("both names are the same commit and models");
  const of = (v: { commit: string; overrides: ModelOverrides }) => results.filter((r) => r.definitions === v.commit && variantKey("", overridesOf(r)) === variantKey("", v.overrides));
  const ids = [...new Set([...of(va), ...of(vb)].map((r) => r.case))].sort();
  const cases = ids.map((id): CaseComparison => {
    const ra = of(va).filter((r) => r.case === id);
    const rb = of(vb).filter((r) => r.case === id);
    const [sa, sb] = [side(ra), side(rb)];
    const notes: string[] = [];
    if (sa.trials !== sb.trials) notes.push(`A has ${sa.trials} trials and B has ${sb.trials}, so the pass counts do not compare directly`);
    if (new Set([...ra, ...rb].map((r) => r.caseHash)).size > 1) notes.push("the case was edited between the two runs");
    if (!sa.trials || !sb.trials) notes.push(`${sa.trials ? "B" : "A"} has no trials of this case`);
    return { case: id, a: sa, b: sb, changed: sa.passes !== sb.passes || sa.allPassed !== sb.allPassed, notes };
  });
  const per = (v: typeof va) => [...new Set(of(v).map((r) => of(v).filter((x) => x.case === r.case).length))].sort((x, y) => x - y);
  const [ta, tb] = [per(va), per(vb)];
  const count = (t: number[]) => (t.length === 1 ? String(t[0]) : t.join(" to "));
  const changed = cases.filter((c) => c.changed).map((c) => c.case);
  const summary = `${count(ta)} trials per case at A, ${count(tb)} at B. ${changed.length ? `Pass counts differ in ${changed.length} of ${cases.length} cases: ${changed.join(", ")}.` : "Pass counts are the same in every case."} `
    + "These are counts from few trials, not a verdict: one trial more or fewer passing in a case is within what chance produces.";
  return { a: first, b: second, overridesA: va.overrides, overridesB: vb.overrides, trialsA: ta.at(-1) ?? 0, trialsB: tb.at(-1) ?? 0, cases, changed, summary };
}
