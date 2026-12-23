// A start's browser check: the checks a role's answer holds, written as Playwright tests, run for real in a browser
// against versions of the page. The checker's checks must pass on the right page and fail on each wrong one; the judge's
// corrected check must pass on the right page and fail on the page as it was. Each version is a fresh workspace on the
// case's base commit with the start's folder of files put over it, run by the executor's own browser as a run's are.
import { join } from "node:path";
import { acceptChecks, lostBrowser, type CheckFile, type CheckResult, type Definitions, type Executor, type Json } from "@conveyor/kernel";
import type { BenchCase } from "../cases.ts";
import { inFreshWorkspace, tailOf } from "../run.ts";
import { writeInto } from "./played.ts";
import type { Start } from "./start.ts";

export interface BrowserCheck {
  /** Only the answer's checks with this verdict count: the judge's corrections, `check-wrong`. Every check counts when absent. */
  verdict?: string;
  /** A version of the page: the start's folder put over the case's base, or none for the page as it was. */
  pages: { name: string; files?: string; expect: "pass" | "fail" }[];
}

/** The checks of an answer that are fit to run, as the engine accepts them. */
export function checksOf(output: Json, only?: string): { files: CheckFile[]; rejected: string[] } {
  const list = (output as { checks?: unknown } | null)?.checks;
  const kept = Array.isArray(list) ? list.filter((c) => only === undefined || (c as { verdict?: unknown } | null)?.verdict === only) : [];
  const { checks, rejected } = acceptChecks({ checks: kept });
  return { files: checks, rejected };
}

const said = (r: CheckResult) => `${r.name} ${r.notRun ? `did not run (${r.notRun})` : r.status}${r.message ? `: ${r.message.replace(/\s+/g, " ").slice(0, 160)}` : ""}`;

/**
 * Runs the checks on every version; exit 0 when each version did what the start expects of it. `lost` says why the run
 * could not be scored, which is never the model's: the start's own page did not start, the browser could not launch, or a
 * check's runner was lost. A check that did not compile is the model's.
 */
export async function runBrowserCheck(input: {
  start: Start; check: BrowserCheck; output: Json; executor?: Executor; definitions: Definitions; from: string; work: string; dir: string; runId: string;
}): Promise<{ exitCode: number; output: string; lost: string | null }> {
  const { start, check } = input;
  const c: BenchCase = start.case;
  const settings = c.browser!;
  const { files, rejected } = checksOf(input.output, check.verdict);
  const lines = rejected.map((r) => `left out: ${r}`);
  if (!files.length) return { exitCode: 1, lost: null, output: [`no check fit to run${check.verdict ? ` with the verdict ${check.verdict}` : ""}`, ...lines].join("\n") };
  let wrong = 0;
  const lost: string[] = [];
  for (const [n, page] of check.pages.entries()) {
    const seen = await inFreshWorkspace({
      ...(input.executor && { executor: input.executor }), definitions: input.definitions, environment: c.environment, from: input.from, ref: c.base, hidden: [],
      tree: join(input.work, `page-${n}`), dir: join(input.dir, `page-${n}`), runId: `${input.runId}-page${n}`,
    }, async (workspace, signal) => {
      if (!workspace.browse) throw new Error("this executor has no browser: a browser check needs the Docker executor");
      if (page.files) await writeInto(workspace, signal, join(start.dir, page.files));
      return workspace.browse({ settings, pages: [], signIn: null, pictures: false, checks: { files }, signal }, signal);
    });
    if (!seen.started) {
      lost.push(`${page.name}: the app did not start: ${seen.reason.slice(0, 300)}`);
      lines.push(lost.at(-1)!);
      continue;
    }
    const results = lostBrowser(seen.checks) ?? [];
    for (const r of results) if (r.notRun === "lost" || r.notRun === "stopped") lost.push(`${page.name}: ${r.name} ${r.notRun === "lost" ? "lost its browser" : "was stopped"}`);
    const ran = results.filter((r) => !r.notRun);
    const good = page.expect === "pass" ? results.length === files.length && results.every((r) => r.status === "passed") : ran.some((r) => r.status === "failed");
    if (!good) wrong++;
    lines.push(`${page.name} (${page.expect === "pass" ? "every check should pass" : "a check should fail"}): ${good ? "as expected" : "WRONG"}; ${results.map(said).join("; ")}`);
  }
  return { exitCode: wrong || lost.length ? 1 : 0, output: tailOf(lines.join("\n")), lost: lost.length ? lost.join("; ") : null };
}
