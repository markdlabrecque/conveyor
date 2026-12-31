// A real case's hidden check, run with no model on three trees built from the pinned inputs: the base with nothing
// done, the change the ticket was delivered as, and that change without the files the check is about. The first and
// last must fail and the middle one pass; a check that does otherwise cannot tell a right solution from a wrong one.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { git, type Executor } from "@conveyor/kernel";
import { checkout, fetchSource, loadCases, type BenchCase } from "./cases.ts";
import { benchDefinitions } from "./factory.ts";
import { runHidden } from "./run.ts";

export type Way = "nothing" | "delivered" | "wrong";

export interface CheckResult {
  case: string;
  way: Way;
  /** What a hidden check that works does on this tree. */
  wanted: "pass" | "fail";
  exitCode: number;
  /** The end of the check's own output. */
  output: string;
  ok: boolean;
}

export interface CheckOptions {
  factory: string;
  data: string;
  /** Where the fetched repositories and the trees checked go; `data` when absent. */
  scratch?: string;
  definitions?: string;
  /** The folder whose factories/ holds saved plain folder versions, for `definitions` and for saving the version run. */
  versions?: string;
  cases?: string[];
  executor?: Executor;
  onResult?: (result: CheckResult) => void;
}

/** The trees a case is checked on, with what each is meant to do. A case that leaves nothing out has no wrong solution of its own. */
export function waysOf(c: Pick<BenchCase, "source">): { way: Way; wanted: "pass" | "fail" }[] {
  return [
    { way: "nothing", wanted: "fail" },
    { way: "delivered", wanted: "pass" },
    ...(c.source?.leaveOut.length ? [{ way: "wrong" as const, wanted: "fail" as const }] : []),
  ];
}

/** The tree of one way: a repository whose files are the way's, made in `dest`. */
export async function treeFor(c: BenchCase, way: Way, data: string, dest: string): Promise<void> {
  const source = c.source!;
  const base = await fetchSource(c, data, c.base);
  if (way === "nothing") {
    await checkout(c, base, dest, c.base);
    return;
  }
  const bare = await fetchSource(c, data, source.solution);
  await checkout(c, bare, dest, source.solution);
  if (way === "delivered") return;
  await git(dest, "fetch", "--quiet", "--no-tags", base, c.base);
  for (const path of source.leaveOut) {
    const inBase = (await git(dest, "ls-tree", c.base, "--", path)).trim() !== "";
    if (inBase) await git(dest, "checkout", c.base, "--", path);
    else await git(dest, "rm", "--quiet", "-r", "-f", "--ignore-unmatch", "--", path);
  }
}

export async function checkCases(options: CheckOptions): Promise<CheckResult[]> {
  const all = (await loadCases(options.factory)).filter((c) => c.source);
  const wanted = options.cases ?? all.map((c) => c.id);
  const unknown = wanted.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`no case with a source named ${unknown.join(", ")}; the cases are ${all.map((c) => c.id).join(", ")}`);
  const loaded = await benchDefinitions(options);
  const results: CheckResult[] = [];
  for (const c of all.filter((x) => wanted.includes(x.id))) {
    for (const { way, wanted: want } of waysOf(c)) {
      const scratch = options.scratch ?? options.data;
      const work = join(scratch, "check-work", `${c.id}-${way}`);
      await mkdir(work, { recursive: true });
      const tree = join(work, "tree");
      try {
        await treeFor(c, way, scratch, tree);
        const { exitCode, output } = await runHidden({ executor: options.executor, c, id: `${c.id}-${way}`, tree, definitions: loaded.definitions, data: scratch });
        const result: CheckResult = { case: c.id, way, wanted: want, exitCode, output, ok: (exitCode === 0) === (want === "pass") };
        results.push(result);
        options.onResult?.(result);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  }
  return results;
}

export function formatChecks(results: CheckResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.case.padEnd(28)} ${r.way.padEnd(10)} ${r.exitCode === 0 ? "passes" : `fails (exit ${r.exitCode})`}  ${r.ok ? "as it should" : `WRONG: it should ${r.wanted}`}`);
  }
  return lines.join("\n");
}
