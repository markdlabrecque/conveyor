// The captain's margin for one role scored alone: no start with fewer passes than the baseline model, no labelled fault the
// baseline caught that the swapped model missed outright, and cheaper per trial. Pure: saved numbers in, verdict out.
import type { Score } from "../review/score.ts";

/** One start's saved trials for one model, summed. `durationMs` is the measured call's own time, as the harness records it. */
export interface StartSide { trials: number; passes: number; costUsd: number; durationMs: number }
export interface StartScore { start: string; baseline: StartSide; swapped: StartSide }

/** Means per trial across all of a role's starts. */
export interface OneRoleTotals { trials: number; passes: number; costUsd: number | null; seconds: number | null }

export interface OneRoleVerdict {
  role: string;
  verdict: "switch" | "keep";
  why: string[];
  starts: StartScore[];
  baseline: OneRoleTotals | null;
  swapped: OneRoleTotals | null;
  /** The labelled faults the baseline caught that the swap missed outright, for a role the fault set scores. */
  missedFaults: string[];
}

/** The faults the baseline model caught at least once that the swapped model never caught. */
export function missedFaults(baseline: Score, swapped: Score): string[] {
  return baseline.faults.filter((f) => f.caught > 0 && !swapped.faults.some((g) => g.fault === f.fault && g.caught > 0)).map((f) => f.fault);
}

function totalsOf(sides: StartSide[]): OneRoleTotals {
  const trials = sides.reduce((t, s) => t + s.trials, 0);
  return {
    trials, passes: sides.reduce((t, s) => t + s.passes, 0),
    costUsd: trials ? sides.reduce((t, s) => t + s.costUsd, 0) / trials : null,
    seconds: trials ? sides.reduce((t, s) => t + s.durationMs, 0) / trials / 1000 : null,
  };
}

export function decideOneRole(input: {
  role: string;
  baseline: string;
  /** The trials the suite asks of each start and model. */
  trials: number;
  starts: StartScore[];
  /** `complete` is whether the set has items and every one has its trials on both models; a set not fully reviewed measures nothing. */
  faults?: { baseline: Score; swapped: Score; complete: boolean } | null;
}): OneRoleVerdict {
  const { role, starts } = input;
  const faults = input.faults ?? null;
  if (!starts.length && !faults) {
    return { role, verdict: "keep", why: ["no start measures this role yet; nothing measured"], starts, baseline: null, swapped: null, missedFaults: [] };
  }
  const why: string[] = [];
  let ok = true;
  for (const s of starts) {
    if (s.baseline.trials < input.trials || s.swapped.trials < input.trials) {
      ok = false;
      why.push(`${s.start}: only ${s.baseline.trials} baseline and ${s.swapped.trials} swapped trials of ${input.trials}, so it is not measured`);
    } else if (s.swapped.passes < s.baseline.passes) {
      ok = false;
      why.push(`${s.start}: ${s.swapped.passes}/${s.swapped.trials} passed against ${s.baseline.passes}/${s.baseline.trials} on ${input.baseline}`);
    }
  }
  const missed = faults ? missedFaults(faults.baseline, faults.swapped) : [];
  if (faults && !faults.complete) {
    ok = false;
    why.push("the labelled fault set is not fully reviewed on both models, so it is not measured");
  }
  if (missed.length) {
    ok = false;
    why.push(`missed ${missed.length} fault${missed.length === 1 ? "" : "s"} ${input.baseline} caught: ${missed.join(", ")}`);
  }
  const baseline = starts.length ? totalsOf(starts.map((s) => s.baseline)) : null;
  const swapped = starts.length ? totalsOf(starts.map((s) => s.swapped)) : null;
  if (baseline?.costUsd != null && swapped?.costUsd != null && swapped.costUsd >= baseline.costUsd) {
    ok = false;
    why.push(`not cheaper: $${swapped.costUsd.toFixed(4)} a trial against $${baseline.costUsd.toFixed(4)}`);
  }
  if (ok) why.push(`holds the margin on ${starts.length} start${starts.length === 1 ? "" : "s"}${faults ? " and the fault set" : ""}`);
  return { role, verdict: ok ? "switch" : "keep", why, starts, baseline, swapped, missedFaults: missed };
}
