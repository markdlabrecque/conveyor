// The planner and implementer starts of the real cases. A real case names the journal run its ticket was delivered in
// (`source.run`); the plan that run's person approved is read from that journal and played as the planner for the
// implementer's start, so the implementer is measured from the plan a real run reached. Only data is written: the
// repositories stay in the bench data folder, where `source` has them fetched.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashOf, type Json } from "@conveyor/kernel";
import { loadCases, type BenchCase } from "../cases.ts";
import { missed, type Expects } from "./expects.ts";
import { startsDir, type StartDef } from "./start.ts";

/** The steps whose answer is a plan: `refine` and `replan` revise `plan`, and the newest of the three is the one that was approved. */
const PLAN_STEPS = ["plan", "refine", "replan"];

interface JournalStep { step: string; visit: number; status: string; startedAt: number; output: Json }

/** The steps of one run, read from the journal without ever writing to it: it belongs to a running service. */
function stepsOf(journal: string, runId: string): JournalStep[] {
  const db = new DatabaseSync(journal, { readOnly: true });
  try {
    return (db.prepare("select row from steps where run_id = ?").all(runId) as { row: string }[]).map((r) => JSON.parse(r.row) as JournalStep);
  } finally {
    db.close();
  }
}

/**
 * The plan the run's person approved: the newest finished plan, refine or replan that started before the newest approval.
 * A rejected plan's approve step is recorded as succeeded too, with `choice: "reject"`, so only the choice says it was approved.
 */
export function approvedPlan(journal: string, runId: string): { [k: string]: Json } {
  const steps = stepsOf(journal, runId);
  if (!steps.length) throw new Error(`the journal has no steps for run ${runId}`);
  const approval = steps.filter((s) => s.step === "approve" && s.status === "succeeded" && (s.output as { choice?: Json } | null)?.choice === "approve")
    .sort((a, b) => a.startedAt - b.startedAt || a.visit - b.visit).at(-1);
  if (!approval) throw new Error(`run ${runId} never had its plan approved`);
  const plans = steps.filter((s) => PLAN_STEPS.includes(s.step) && s.status === "succeeded" && s.startedAt < approval.startedAt && s.output && typeof s.output === "object" && !Array.isArray(s.output))
    .sort((a, b) => a.startedAt - b.startedAt || a.visit - b.visit);
  const newest = plans.at(-1);
  if (!newest) throw new Error(`run ${runId} has no finished plan before its approval`);
  return newest.output as { [k: string]: Json };
}

/** What a case's real starts are: the planner must list the files the hidden check is about, and ask nothing. */
function startsOf(c: BenchCase, plan: { [k: string]: Json }): { planner: StartDef; implementer: StartDef } {
  if (!c.source || !c.hidden) throw new Error(`case ${c.id}: a real start needs a case with a source and a hidden check`);
  if (plan.needs_input === true) throw new Error(`case ${c.id}: the recorded plan asks a question, so it was not an approved plan`);
  const expects: Expects = { asks: false, files: c.source.leaveOut };
  const problems = missed(plan, expects);
  if (problems.length) throw new Error(`case ${c.id}: the recorded plan does not meet its own planner start: ${problems.join("; ")}`);
  return {
    planner: { role: "planner", measured: { agent: "planner", visit: 1 }, played: [], check: { expects } },
    implementer: { role: "implementer", measured: { agent: "implementer", visit: 1 }, played: [{ agent: "planner", visit: 1, output: plan }], check: { run: c.hidden.run, caseHidden: true } },
  };
}

/**
 * Writes `starts/planner` and `starts/implementer` of every real case (or the named ones) from the journal. A start whose
 * data did not change is left as it is, pin included; one that changed loses its pin until `convey bench pin` writes it.
 * Returns the ids of the starts written.
 */
export async function writeRealStarts(options: { factory: string; journal: string; cases?: string[] }): Promise<string[]> {
  if (!existsSync(options.journal)) throw new Error(`no journal at ${options.journal}`);
  const all = (await loadCases(options.factory)).filter((c) => c.source);
  const unknown = (options.cases ?? []).filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`no case with a source named ${unknown.join(", ")}; they are ${all.map((c) => c.id).join(", ")}`);
  const written: string[] = [];
  for (const c of options.cases ? all.filter((x) => options.cases!.includes(x.id)) : all) {
    const made = startsOf(c, approvedPlan(options.journal, c.source!.run));
    for (const [name, def] of Object.entries(made)) {
      const dir = join(startsDir(c), name);
      const path = join(dir, "start.json");
      const had = existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as StartDef) : null;
      const { input: _pin, ...rest } = had ?? ({} as StartDef);
      if (had && hashOf(rest as unknown as Json) === hashOf(def as unknown as Json)) continue;
      await mkdir(dir, { recursive: true });
      await writeFile(path, `${JSON.stringify(def, null, 2)}\n`);
      written.push(`${c.id}/${name}`);
    }
  }
  return written;
}
