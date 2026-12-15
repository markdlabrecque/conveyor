// Two definitions commits, case by case. It reports counts and says how many
// trials stand behind them; it never calls a difference an improvement.
import type { TrialResult } from "./run.ts";

export interface Side {
  trials: number;
  passes: number;
  allPassed: boolean;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  fixRounds: number | null;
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
  trialsA: number;
  trialsB: number;
  cases: CaseComparison[];
  changed: string[];
  summary: string;
}

const mean = (rs: TrialResult[], pick: (r: TrialResult) => number) => (rs.length ? rs.reduce((s, r) => s + pick(r), 0) / rs.length : null);

function side(rs: TrialResult[]): Side {
  const passes = rs.filter((r) => r.passed).length;
  return {
    trials: rs.length, passes, allPassed: rs.length > 0 && passes === rs.length,
    costUsd: mean(rs, (r) => r.costUsd), inputTokens: mean(rs, (r) => r.inputTokens), outputTokens: mean(rs, (r) => r.outputTokens),
    durationMs: mean(rs, (r) => r.durationMs), fixRounds: mean(rs, (r) => r.fixRounds),
  };
}

/** A commit given by any unique prefix, among the commits that have results. */
export function resolveCommit(results: TrialResult[], prefix: string): string {
  const known = [...new Set(results.map((r) => r.definitions))];
  const found = known.filter((c) => c.startsWith(prefix));
  if (found.length !== 1) throw new Error(found.length ? `"${prefix}" names more than one commit with results` : `no bench results at definitions commit "${prefix}"; run foundry bench run --definitions ${prefix}`);
  return found[0]!;
}

export function compareBench(results: TrialResult[], a: string, b: string): Comparison {
  const first = resolveCommit(results, a);
  const second = resolveCommit(results, b);
  if (first === second) throw new Error("both names are the same commit");
  const of = (commit: string) => results.filter((r) => r.definitions === commit);
  const ids = [...new Set(results.filter((r) => r.definitions === first || r.definitions === second).map((r) => r.case))].sort();
  const cases = ids.map((id): CaseComparison => {
    const ra = of(first).filter((r) => r.case === id);
    const rb = of(second).filter((r) => r.case === id);
    const [sa, sb] = [side(ra), side(rb)];
    const notes: string[] = [];
    if (sa.trials !== sb.trials) notes.push(`A has ${sa.trials} trials and B has ${sb.trials}, so the pass counts do not compare directly`);
    if (new Set([...ra, ...rb].map((r) => r.caseHash)).size > 1) notes.push("the case was edited between the two runs");
    if (!sa.trials || !sb.trials) notes.push(`${sa.trials ? "B" : "A"} has no trials of this case`);
    return { case: id, a: sa, b: sb, changed: sa.passes !== sb.passes || sa.allPassed !== sb.allPassed, notes };
  });
  const per = (commit: string) => [...new Set(of(commit).map((r) => of(commit).filter((x) => x.case === r.case).length))].sort((x, y) => x - y);
  const [ta, tb] = [per(first), per(second)];
  const count = (t: number[]) => (t.length === 1 ? String(t[0]) : t.join(" to "));
  const changed = cases.filter((c) => c.changed).map((c) => c.case);
  const summary = `${count(ta)} trials per case at A, ${count(tb)} at B. ${changed.length ? `Pass counts differ in ${changed.length} of ${cases.length} cases: ${changed.join(", ")}.` : "Pass counts are the same in every case."} `
    + "These are counts from few trials, not a verdict: one trial more or fewer passing in a case is within what chance produces.";
  return { a: first, b: second, trialsA: ta.at(-1) ?? 0, trialsB: tb.at(-1) ?? 0, cases, changed, summary };
}
