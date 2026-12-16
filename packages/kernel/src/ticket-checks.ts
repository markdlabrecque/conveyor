// The ticket-checks step: the checks the checker agent wrote run in the browser container on the old version and on the
// new one, each on an app of its own. What a check says is judged by `stand` (checks.ts); this file orders the runs.
import { abortable, BROWSER_BUDGET_MS, credentials, type BrowserRun, type Browsed } from "./browse.ts";
import { CHECK_ROUNDS, stand, type CheckFile, type CheckLine, type CheckResult } from "./checks.ts";
import type { Workspace } from "./executor.ts";

export interface ChecksOutput {
  outcome: "none" | "ran" | "not-verified";
  head?: string;
  /** What a person is told in one line. */
  line: string;
  /** A check failed twice on the new version, or the checker named a visual fault: the fixer's to repair. */
  broken: boolean;
  results: CheckLine[];
  /** Visual faults the checker named from the pictures; the fixer sees them once, in the first round. */
  faults: string[];
  /** Checks still failing when the rounds ended, with the project's `unmet` set to open. */
  unmet: string[];
  reason: string;
  notes: string[];
  /** The checks as one text, kept outside the working copy. */
  artifact?: string;
}

export interface ChecksRun extends Pick<BrowserRun, "runId" | "settings" | "ticket" | "baseCommit" | "head" | "workspace" | "makeBase" | "artifacts" | "signal" | "budgetMs"> {
  checks: CheckFile[];
  faults: string[];
  /** Which visit of the step this is: the first round is 1, and the fixer has had `round - 1` turns. */
  round: number;
  artifact?: string;
}

const empty = (o: Partial<ChecksOutput> & Pick<ChecksOutput, "outcome" | "line">): ChecksOutput => ({ broken: false, results: [], faults: [], unmet: [], reason: "", notes: [], ...o });

const byName = (results: CheckResult[] | undefined, name: string) => results?.find((r) => r.name === name);

export async function runChecks(run: ChecksRun): Promise<{ status: "succeeded" | "failed"; output: ChecksOutput }> {
  const done = (output: ChecksOutput) => ({ status: (output.broken ? "failed" : "succeeded") as "succeeded" | "failed", output: { ...output, head: run.head, ...(run.artifact && { artifact: run.artifact }) } });
  const outer = run.signal;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(run.budgetMs ?? BROWSER_BUDGET_MS)]);
  const notes: string[] = [];
  if (!run.checks.length && !run.faults.length) return done(empty({ outcome: "none", line: "No ticket checks were written." }));
  try {
    if (!run.workspace.browse) return done(empty({ outcome: "not-verified", line: "Ticket checks were not run: this run has no browser." }));
    const signIn = await credentials(run, [{ name: "checks", address: "/", signIn: true }], notes);
    const request = { settings: run.settings, pages: [], signIn, pictures: false, checks: { files: run.checks }, signal };

    let before: Browsed;
    let base: Workspace | undefined;
    try {
      try {
        base = await abortable(run.makeBase(run.baseCommit), signal, (late) => void late.dispose().catch(() => {}));
      } catch (error) {
        signal.throwIfAborted();
        before = { started: false, reason: (error as Error).message, shots: [], notes: [] };
      }
      before ??= await base!.browse!(request, signal);
    } finally {
      await base?.dispose().catch(() => {});
    }
    outer.throwIfAborted();
    const after = await run.workspace.browse(request, signal);
    outer.throwIfAborted();
    notes.push(...before.notes, ...after.notes);
    if (!after.started) {
      const reason = after.reason.slice(-1500);
      return done(empty({ outcome: "not-verified", broken: before.started, notes, reason, line: "The new version did not start for the ticket checks." }));
    }
    // A failure is run again on an app started fresh: a different answer is unstable and blocks nothing.
    const failedNow = (after.checks ?? []).filter((r) => r.status === "failed").map((r) => r.name);
    const again = failedNow.length ? (await run.workspace.browse({ ...request, checks: { files: run.checks, only: failedNow } }, signal)).checks : undefined;
    outer.throwIfAborted();
    const results = run.checks.flatMap((c) => stand(byName(before.started ? before.checks : undefined, c.name), byName(after.checks, c.name), byName(again, c.name)) ?? []);
    const failed = results.filter((r) => r.standing === "failed");
    // Faults the checker named go to the fixer once; the fixer's round is the answer to them.
    const faults = run.round === 1 ? run.faults : [];
    const final = run.round > CHECK_ROUNDS;
    const open = (run.settings.unmet ?? "open") === "open";
    const stillFailing = failed.length > 0;
    const broken = (stillFailing || faults.length > 0) && !(final && open);
    const proofs = results.filter((r) => r.standing === "proof").length;
    const line = [
      `${proofs} of ${results.length} ticket checks fail before the change and pass after it`,
      results.some((r) => r.standing === "already-true") ? `${results.filter((r) => r.standing === "already-true").length} already true before` : "",
      results.some((r) => r.standing === "unstable") ? `${results.filter((r) => r.standing === "unstable").length} unstable` : "",
      stillFailing ? `Not met: ${failed.map((f) => f.name).join(", ")}` : "",
    ].filter(Boolean).join("; ") + ".";
    return done(empty({
      outcome: "ran", broken, results, faults, notes, line,
      unmet: final && open ? failed.map((f) => f.name) : [],
      reason: broken ? [...failed.map((f) => `${f.name}: ${f.message}`), ...faults.map((f) => `visual fault: ${f}`)].join("\n").slice(0, 1500) : "",
    }));
  } catch (error) {
    outer.throwIfAborted();
    const why = signal.aborted ? "the step ran out of its time" : (error as Error).message.split("\n")[0]!;
    return done(empty({ outcome: "not-verified", notes, reason: why, line: `Ticket checks were not run: ${why}` }));
  }
}
