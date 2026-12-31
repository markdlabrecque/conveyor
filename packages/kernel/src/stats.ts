// The metrics, computed from the journal's projections.
import { isVersionId, versionFiles } from "./load.ts";
import { bothNames } from "./names.ts";
import { standing } from "./standing.ts";
import type { Event, GateRow, JournalStore, RunRow, StepRow } from "./journal.ts";

export const GROUPS = ["workflow", "step", "project", "model", "commit", "approval"] as const;
export type Group = (typeof GROUPS)[number];

export interface Filter { since?: number; project?: string; workflow?: string; run?: string; where?: (run: RunRow) => boolean }

export interface RunMetrics {
  runs: number;
  delivered: number;
  needsPerson: number;
  failed: number;
  cancelled: number;
  /** Runs stopped by a usage limit, which go on by themselves. */
  parked: number;
  /** Queued runs held back by the daily cap or an unreachable model. */
  held: number;
  /** Delivered against needs_person and failed. */
  deliveryRate: number | null;
  /** Delivered change requests a person merged, and ones closed unmerged. Delivered is not accepted. */
  merged: number;
  closedUnmerged: number;
  /** Merged against merged and closed unmerged: the change requests that were decided. */
  mergedRate: number | null;
  /** Decided change requests that people added commits to. */
  peopleCommitRate: number | null;
  /** Revisions Conveyor made, per decided change request. */
  revisions: number | null;
  /** Gates that passed on their first execution in a run. */
  verifyFirstTryRate: number | null;
  /** Reviews that named a blocking finding. */
  reviewBlockRate: number | null;
  fixRounds: number | null;
  /** Gates and deliveries per run that a rule checked by code blocked. */
  ruleBlocks: number | null;
  /** Gates that failed once and then differed when run again on the same tree, per run. */
  unstableGates: number | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  gateWaitMs: number | null;
}

export interface StepMetrics {
  executions: number;
  succeeded: number;
  failed: number;
  attempts: number;
  durationMs: number | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  turns: number | null;
  verifyFirstTryRate: number | null;
  reviewBlockRate: number | null;
  gateWaitMs: number | null;
}

export interface Row<T> { group: { [key: string]: string }; metrics: T }
export interface Stats {
  runs: Row<RunMetrics>[];
  steps: Row<StepMetrics>[];
  /** List-price dollars spent by every run in the last 24 hours, which the daily cap is held against. */
  spentLast24hUsd: number;
}

/** A metric as `convey stats` and the web page print it. */
export function formatMetric(name: string, value: number | null): string {
  if (value === null) return "-";
  if (name.endsWith("Rate")) return `${(value * 100).toFixed(0)}%`;
  if (name.endsWith("Ms")) return value < 1000 ? `${value.toFixed(0)}ms` : `${(value / 1000).toFixed(1)}s`;
  if (name === "costUsd") return `$${value.toFixed(4)}`;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const share = <T>(items: T[], test: (item: T) => boolean) => mean(items.map((i) => (test(i) ? 1 : 0)));
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

const firstGates = (steps: StepRow[]) => steps.filter((s) => s.kind === "gate" && !s.baseline && s.visit === 1 && s.finishedAt !== null);
const blocking = (step: StepRow) => (step.output as { blocking?: unknown } | null)?.blocking;
const reviews = (steps: StepRow[]) => steps.filter((s) => s.kind === "agent" && Array.isArray(blocking(s)));
const blocked = (step: StepRow) => (blocking(step) as unknown[]).length > 0;
const ruleBlocked = (step: StepRow) => ((step.output as { rules?: { blocked?: unknown[] } } | null)?.rules?.blocked?.length ?? 0) > 0;
const unstable = (step: StepRow) => step.kind === "gate" && !step.baseline && ((step.output as { unstable?: unknown[] } | null)?.unstable?.length ?? 0) > 0;
const waits = (gates: GateRow[]) => gates.flatMap((g) => (g.answeredAt === null ? [] : [g.answeredAt - g.openedAt]));

/** How a delivered change request ended, as the journal recorded it. */
export interface Outcome { state: "merged" | "closed"; peopleCommits: number; revisions: number }

export const outcomeOf = (events: Event[]): Outcome | null => {
  const found = events.findLast((e) => e.type === "change.outcome");
  return found ? (found.payload as unknown as Outcome) : null;
};

/** A run's total of cost or tokens: its steps' and those of the model calls that are no step, such as its diagnosis. */
export function runTotal(run: RunRow, steps: StepRow[], key: "costUsd" | "inputTokens" | "outputTokens"): number {
  return sum(steps.map((s) => s[key])) + (run.outsideSteps?.[key] ?? 0);
}

const fixRoundsOf = (steps: StepRow[]) => new Set(steps.filter((s) => s.round > 0).map((s) => `${s.loop} ${s.round}`)).size;

function runMetrics(runs: RunRow[], steps: StepRow[], gates: GateRow[], outcomes: Map<string, Outcome>, held: Set<string>): RunMetrics {
  const decided = runs.flatMap((r) => outcomes.get(r.runId) ?? []);
  const ended = runs.filter((r) => r.finishedAt !== null);
  const count = (state: string) => runs.filter((r) => r.state === state).length;
  const stepsOf = (run: RunRow) => steps.filter((s) => s.runId === run.runId);
  const perRun = (value: (s: StepRow) => number) => mean(ended.map((r) => sum(stepsOf(r).map(value))));
  return {
    runs: runs.length,
    delivered: count("delivered"),
    needsPerson: count("needs_person"),
    failed: count("failed"),
    cancelled: count("cancelled"),
    parked: count("parked"),
    held: runs.filter((r) => held.has(r.runId)).length,
    deliveryRate: share(ended.filter((r) => r.state !== "cancelled"), (r) => r.state === "delivered"),
    merged: decided.filter((o) => o.state === "merged").length,
    closedUnmerged: decided.filter((o) => o.state === "closed").length,
    mergedRate: share(decided, (o) => o.state === "merged"),
    peopleCommitRate: share(decided, (o) => o.peopleCommits > 0),
    revisions: mean(decided.map((o) => o.revisions)),
    verifyFirstTryRate: share(firstGates(steps), (s) => s.status === "succeeded"),
    reviewBlockRate: share(reviews(steps), blocked),
    fixRounds: mean(ended.map((r) => fixRoundsOf(stepsOf(r)))),
    ruleBlocks: perRun((s) => (ruleBlocked(s) ? 1 : 0)),
    unstableGates: mean(ended.map((r) => stepsOf(r).filter(unstable).length)),
    costUsd: mean(ended.map((r) => runTotal(r, stepsOf(r), "costUsd"))),
    inputTokens: mean(ended.map((r) => runTotal(r, stepsOf(r), "inputTokens"))),
    outputTokens: mean(ended.map((r) => runTotal(r, stepsOf(r), "outputTokens"))),
    durationMs: mean(ended.map((r) => r.finishedAt! - r.createdAt)),
    gateWaitMs: mean(ended.map((r) => sum(waits(gates.filter((g) => g.runId === r.runId))))),
  };
}

function stepMetrics(steps: StepRow[], gates: GateRow[]): StepMetrics {
  const ended = steps.filter((s) => s.finishedAt !== null);
  const own = new Set(steps.map((s) => `${s.runId} ${s.step} ${s.visit}`));
  return {
    executions: steps.length,
    succeeded: steps.filter((s) => s.status === "succeeded").length,
    failed: steps.filter((s) => s.status === "failed" || s.status === "error").length,
    attempts: sum(steps.map((s) => s.attempts)),
    durationMs: mean(ended.map((s) => s.finishedAt! - s.startedAt)),
    costUsd: mean(ended.map((s) => s.costUsd)),
    inputTokens: mean(ended.map((s) => s.inputTokens)),
    outputTokens: mean(ended.map((s) => s.outputTokens)),
    turns: mean(ended.map((s) => s.turns)),
    verifyFirstTryRate: share(firstGates(steps), (s) => s.status === "succeeded"),
    reviewBlockRate: share(reviews(steps), blocked),
    gateWaitMs: mean(waits(gates.filter((g) => own.has(`${g.runId} ${g.step} ${g.visit}`)))),
  };
}

/** One run's own numbers, counted as the metrics above count them. An unfinished run has what it has so far. */
export interface RunFigures extends RunRow {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Null until the run ends. */
  durationMs: number | null;
  gateWaitMs: number;
  /** Time in steps that asked no person anything. */
  workingMs: number;
  fixRounds: number;
  ruleBlocks: number;
  unstableGates: number;
  /** Gates passed on their first execution, out of the gates that had one. */
  firstGates: [number, number];
  /** Reviews with a blocking finding, out of all reviews. */
  reviews: [number, number];
  /** It got as far as a check of its own change. */
  checked: boolean;
  outcome: Outcome | null;
}

export async function runFigures(store: JournalStore, filter: Pick<Filter, "where"> = {}): Promise<RunFigures[]> {
  const runs = (await store.runs()).filter((r) => filter.where?.(r) ?? true);
  const allSteps = Map.groupBy(await store.steps(), (s) => s.runId);
  const allGates = Map.groupBy(await store.gates(), (g) => g.runId);
  return Promise.all(runs.map(async (run) => {
    const steps = allSteps.get(run.runId) ?? [];
    const gates = allGates.get(run.runId) ?? [];
    const asked = new Set(gates.map((g) => `${g.step} ${g.visit}`));
    const first = firstGates(steps);
    const reviewed = reviews(steps);
    return {
      ...run,
      costUsd: runTotal(run, steps, "costUsd"),
      inputTokens: runTotal(run, steps, "inputTokens"),
      outputTokens: runTotal(run, steps, "outputTokens"),
      durationMs: run.finishedAt === null ? null : run.finishedAt - run.createdAt,
      gateWaitMs: sum(waits(gates)),
      workingMs: sum(steps.filter((s) => s.finishedAt !== null && !asked.has(`${s.step} ${s.visit}`)).map((s) => s.finishedAt! - s.startedAt)),
      fixRounds: fixRoundsOf(steps),
      ruleBlocks: steps.filter(ruleBlocked).length,
      unstableGates: steps.filter(unstable).length,
      firstGates: [first.filter((s) => s.status === "succeeded").length, first.length] as [number, number],
      reviews: [reviewed.filter(blocked).length, reviewed.length] as [number, number],
      checked: steps.some((s) => s.kind === "gate" && !s.baseline),
      outcome: run.state === "delivered" ? outcomeOf(await store.events(run.runId)) : null,
    };
  }));
}

/** A date, or a span back from now such as 24h or 7d, as a time in milliseconds. */
export function parseSince(text: string): number {
  const relative = /^(\d+)([hd])$/.exec(text);
  const at = relative ? Date.now() - Number(relative[1]) * (relative[2] === "h" ? 3_600_000 : 86_400_000) : Date.parse(text);
  if (Number.isNaN(at)) throw new Error(`since "${text}" is neither a date nor a span such as 24h or 7d`);
  return at;
}

export async function stats(store: JournalStore, by: Group[] = ["workflow"], filter: Filter = {}): Promise<Stats> {
  const runs = (await store.runs()).filter((r) =>
    (filter.since === undefined || r.createdAt >= filter.since) &&
    (filter.run === undefined || r.runId === filter.run) &&
    (filter.project === undefined || bothNames(filter.project).includes(r.project)) &&
    (filter.workflow === undefined || r.workflow === filter.workflow) &&
    (filter.where === undefined || filter.where(r)));
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const steps = (await store.steps()).filter((s) => byId.has(s.runId));
  const gates = (await store.gates()).filter((g) => byId.has(g.runId));
  const outcomes = new Map<string, Outcome>();
  for (const run of runs) {
    const outcome = run.state === "delivered" ? outcomeOf(await store.events(run.runId)) : null;
    if (outcome) outcomes.set(run.runId, outcome);
  }
  const held = new Set<string>();
  for (const run of runs) {
    const hold = run.state === "queued" ? standing(await store.events(run.runId)).hold : null;
    if (hold && !hold.parked) held.add(run.runId);
  }

  // How each run's plan was approved: by an approver's label ("label"), by the engine because nothing needed a person
  // ("auto"), by a person ("person"), or never asked ("none").
  const approvals = new Map<string, string>();
  if (by.includes("approval")) {
    for (const run of runs) {
      const events = await store.events(run.runId);
      const label = events.some((e) => e.type === "ticket.command" && e.payload.via === "label" && e.payload.outcome === "applied");
      const auto = events.some((e) => e.type === "gate.answered" && e.payload.via === "auto");
      approvals.set(run.runId, label ? "label" : auto ? "auto" : gates.some((g) => g.runId === run.runId && g.choice === "approve") ? "person" : "none");
    }
  }
  const value = (key: Group, run: RunRow, step?: StepRow): string =>
    key === "approval" ? approvals.get(run.runId)! : key === "workflow" ? run.workflow : key === "project" ? run.project : key === "commit" ? run.definitions ?? "unpinned"
      : key === "step" ? step!.step : step!.model ?? "none";

  const group = <T>(items: T[], keys: (item: T) => { [k: string]: string }[]) => {
    const groups = new Map<string, { group: { [k: string]: string }; items: T[] }>();
    for (const item of items) {
      for (const key of keys(item)) {
        const name = JSON.stringify(key);
        if (!groups.has(name)) groups.set(name, { group: key, items: [] });
        groups.get(name)!.items.push(item);
      }
    }
    return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, g]) => g);
  };

  // A run has no step of its own. Grouped by model, it counts once under each model it used.
  const runKeys = by.filter((k) => k !== "step");
  const modelsOf = (run: RunRow) => {
    const used = [...new Set(steps.filter((s) => s.runId === run.runId && s.model).map((s) => s.model!))];
    return used.length ? used : ["none"];
  };
  const runRows = group(runs, (run) =>
    (runKeys.includes("model") ? modelsOf(run) : [""]).map((model) =>
      Object.fromEntries(runKeys.map((k) => [k, k === "model" ? model : value(k, run)]))));

  const stepKeys: Group[] = by.includes("step") ? by : [...by, "step"];
  const stepRows = group(steps, (step) => [Object.fromEntries(stepKeys.map((k) => [k, value(k, byId.get(step.runId)!, step)]))]);

  return {
    spentLast24hUsd: await store.spent(Date.now() - 86_400_000),
    runs: runRows.map(({ group: g, items }) => {
      const ids = new Set(items.map((r) => r.runId));
      return { group: g, metrics: runMetrics(items, steps.filter((s) => ids.has(s.runId)), gates.filter((x) => ids.has(x.runId)), outcomes, held) };
    }),
    steps: stepRows.map(({ group: g, items }) => ({ group: g, metrics: stepMetrics(items, gates) })),
  };
}

export interface Compared<T> { group: { [key: string]: string }; a: T | null; b: T | null }

/**
 * Sets two definitions versions side by side: commits, or a plain folder's saved `folder-…` ids, each by any unique
 * prefix. Given where the versions are kept, two saved versions also get the files that differ between them.
 */
export async function compare(
  store: JournalStore, a: string, b: string, by: Group[] = ["workflow"], filter: Filter = {}, versions?: { root: string; data: string },
): Promise<{ a: string; b: string; runs: Compared<RunMetrics>[]; steps: Compared<StepMetrics>[]; files?: string[] }> {
  const commits = [...new Set((await store.runs()).map((r) => r.definitions ?? "unpinned"))];
  const resolve = (prefix: string) => {
    const found = commits.filter((c) => c.startsWith(prefix));
    if (found.length !== 1) throw new Error(found.length ? `"${prefix}" names more than one commit` : `no runs at definitions commit "${prefix}"`);
    return found[0]!;
  };
  const [first, second] = [resolve(a), resolve(b)];
  const all = await stats(store, [...by.filter((k) => k !== "commit"), "commit"], filter);
  const pair = <T>(rows: Row<T>[]): Compared<T>[] => {
    const out = new Map<string, Compared<T>>();
    for (const row of rows) {
      const { commit, ...group } = row.group as { commit: string; [k: string]: string };
      if (commit !== first && commit !== second) continue;
      const name = JSON.stringify(group);
      const entry = out.get(name) ?? { group, a: null, b: null };
      if (commit === first) entry.a = row.metrics;
      if (commit === second) entry.b = row.metrics;
      out.set(name, entry);
    }
    return [...out.values()];
  };
  const files = versions && isVersionId(first) && isVersionId(second) ? await versionFiles(versions.data, first, second, versions.root) : undefined;
  return { a: first, b: second, runs: pair(all.runs), steps: pair(all.steps), ...(files && { files }) };
}
