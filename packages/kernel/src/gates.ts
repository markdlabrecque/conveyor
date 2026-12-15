// How a gate's result is judged against the same gate on the untouched base
// commit. A gate that names its tests is judged test by test; one that does not
// can only be judged by its name.
import { compareTests, type TestReport, type TestStatus } from "./junit.ts";

/** Stands for a failure that names no test, so a crash cannot pass as an old failure. */
export const UNNAMED = "(the gate failed without naming a test)";

export interface Observation { exitCode: number; report: TestReport | null }

/** What the baseline step saw of one gate. */
export interface Baseline { failed: boolean; tests?: { [id: string]: TestStatus } }

export interface Judgement {
  /** What is charged to this change: failing tests, or the marker for a failure with none named. */
  charged: string[];
  /** Failing now and at baseline. */
  preexisting: string[];
  /** Excused by its name alone, because neither run named its tests. */
  unchecked: boolean;
  removed: string[];
  newlySkipped: string[];
}

export function judge(observed: Observation, baseline: Baseline | null): Judgement {
  const now = observed.report?.tests;
  const was = baseline?.tests;
  const compared = now && was ? compareTests(was, now) : null;
  const moved = { removed: compared?.removed ?? [], newlySkipped: compared?.newlySkipped ?? [] };
  if (observed.exitCode === 0) return { charged: [], preexisting: [], unchecked: false, ...moved };
  const failedNow = Object.keys(now ?? {}).filter((id) => now![id] === "failed").sort();
  if (compared && failedNow.length) {
    return { charged: compared.newFailures, preexisting: compared.preexisting, unchecked: false, ...moved };
  }
  // No test-by-test comparison: the only excuse left is that the gate failed before, unreported.
  if (baseline?.failed && !was) return { charged: [], preexisting: failedNow, unchecked: true, ...moved };
  return { charged: failedNow.length ? failedNow : [UNNAMED], preexisting: [], unchecked: false, ...moved };
}

/**
 * A failed gate run again on the same tree. What failed both times is charged;
 * what failed in only one run is unstable and charged to no one.
 */
export function settle(first: Judgement, second: Judgement): { charged: string[]; unstable: string[] } {
  const both = first.charged.filter((id) => second.charged.includes(id));
  const either = [...new Set([...first.charged, ...second.charged])];
  return { charged: both, unstable: either.filter((id) => !both.includes(id)) };
}
