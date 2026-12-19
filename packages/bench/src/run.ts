// Runs each case through the normal engine, against a forge of its own, with the
// model answering for the agents and the case's rule answering the human gates.
// The hidden checks run only after the run has ended, in a fresh workspace made
// from the delivered tree, with the hidden files added in a commit the run never saw.
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  Engine, git, loadDefinitions, LocalExecutor, protectedFiles, SqliteJournal, stats, validate, ValidationError,
  type AgentBackend, type Definitions, type EndState, type Executor, type Project, type RunState,
} from "@foundry/kernel";
import { LocalForge, TicketDeliverer } from "@foundry/trackers";
import { HIDDEN_DIR, loadCases, materialize, type AnswerRule, type BenchCase } from "./cases.ts";
import { caseWorkflow } from "./cost.ts";
import { variantKey, withModels, type ModelOverrides } from "./models.ts";

export interface TrialResult {
  case: string;
  trial: number;
  /** The definitions commit the run used, in full. */
  definitions: string;
  /** The models swapped in for agents, by role; none for a plain run. Results saved before the swap existed lack it. */
  overrides?: ModelOverrides;
  /** The case's hash when the trial ran; a changed case is not comparable. */
  caseHash: string;
  runId: string;
  state: RunState;
  reason: string | null;
  expected: EndState;
  delivered: boolean;
  branch: string | null;
  /** Null when no check ran: nothing was delivered, or the case has none. */
  hidden: { exitCode: number; output: string } | null;
  passed: boolean;
  why: string;
  answers: { step: string; choice: string; rule: number | null }[];
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  fixRounds: number;
  /** Cost of each step that ran, by step name, failed tries too. Results saved before it existed lack it. */
  stepCostUsd?: { [step: string]: number };
  /** Runs of the steps that redo work: a failed gate's fix, a blocking review's rework, a rejected plan's replan. */
  rounds?: Rounds;
  /** The run ended needing a person, whether or not the case expected it. */
  escalated?: boolean;
  at: string;
}

export interface Rounds { fix: number; rework: number; replan: number }

export interface BenchOptions {
  /** The git repository holding factory/ and factory/bench/. */
  factory: string;
  /** The folder this bench uses for its journal, runs and results. Nothing outside it is written. */
  data: string;
  definitions?: string;
  /** Models swapped in for agents by role, for this run only. */
  models?: ModelOverrides;
  trials: number;
  cases?: string[];
  agent: AgentBackend;
  executor?: Executor;
  warn?: (message: string) => void;
  /**
   * Starts no further trial once the trials so far have cost this much at list price. Trials under way finish.
   * The trials run one round at a time, every case once, then every case again, so a stop leaves out the last rounds.
   */
  stopAtUsd?: number;
  /** Called once when the stop left trials out. */
  onStop?: (stop: BenchStop) => void;
  onTrial?: (result: TrialResult) => void;
}

export interface BenchStop {
  stopAtUsd: number;
  spentUsd: number;
  /** The trials never started. */
  leftOut: { case: string; trial: number }[];
}

/** The folder of a variant's trials: a definitions commit, or `<commit>+<role>=<model>...` when models were swapped. */
export const resultsDir = (data: string, variant: string) => join(data, "results", variant);

export async function savedResults(data: string, commit?: string): Promise<TrialResult[]> {
  const commits = commit ? [commit] : existsSync(join(data, "results")) ? await readdir(join(data, "results")) : [];
  const out: TrialResult[] = [];
  for (const c of commits) {
    if (!existsSync(resultsDir(data, c))) continue;
    for (const name of (await readdir(resultsDir(data, c))).filter((n) => n.endsWith(".json")).sort()) {
      out.push(JSON.parse(await readFile(join(resultsDir(data, c), name), "utf8")));
    }
  }
  return out;
}

/**
 * The choice a case gives a gate, and the rule that gave it. A gate no rule covers is rejected; one that cannot
 * be, such as a plan's question, gets null: the bench makes up no answer, and the run needs a person.
 */
export function answerFor(rules: AnswerRule[], gate: { step: string; question: string; choices: string[] }): { choice: string; rule: number | null } | null {
  const index = rules.findIndex((r) => r.step === gate.step && gate.choices.includes(r.choice) && (r.match === undefined || new RegExp(r.match).test(gate.question)));
  if (index >= 0) return { choice: rules[index]!.choice, rule: index };
  return gate.choices.includes("reject") ? { choice: "reject", rule: null } : null;
}

const project = (c: BenchCase, repo: string, forge: string): Project => ({
  type: "project", id: `bench-${c.id}`, repo, branch: "main", tracker: { kind: "local", path: forge },
  environment: c.environment, gates: c.gates, workflow: c.workflow,
});

export async function runBench(options: BenchOptions): Promise<TrialResult[]> {
  const data = join(options.data);
  await mkdir(data, { recursive: true });
  const all = await loadCases(options.factory);
  const wanted = options.cases ?? all.map((c) => c.id);
  const unknown = wanted.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`no case named ${unknown.join(", ")}; the cases are ${all.map((c) => c.id).join(", ")}`);
  const cases = all.filter((c) => wanted.includes(c.id));
  const loaded = await loadDefinitions(options.factory, options.definitions ? { commit: options.definitions } : {});
  if (!loaded.commit) throw new Error("a bench run needs definitions at a commit");
  const commit = loaded.commit;
  const overrides = options.models ?? {};
  const variant = variantKey(commit, overrides);
  const swapped = withModels(loaded.definitions, overrides);

  const store = new SqliteJournal(join(data, "journal.sqlite"));
  const engine = new Engine({
    store, dataDir: data,
    backends: { agent: options.agent, deliver: new TicketDeliverer((p) => new LocalForge(p.tracker!.path as string)) },
    ...(options.executor && { executor: options.executor }),
    ...(options.warn && { warn: options.warn }),
  });
  const results: TrialResult[] = [];
  const next = new Map<string, number>();
  for (const c of cases) next.set(c.id, (await savedResults(data, variant)).filter((r) => r.case === c.id).length);
  let spent = 0;
  let stop: BenchStop | null = null;
  for (let n = 1; n <= options.trials; n++) {
    for (const c of cases) {
      const number = next.get(c.id)! + 1;
      next.set(c.id, number);
      if (options.stopAtUsd !== undefined && spent >= options.stopAtUsd) {
        stop ??= { stopAtUsd: options.stopAtUsd, spentUsd: spent, leftOut: [] };
        stop.leftOut.push({ case: c.id, trial: number });
        continue;
      }
      const result = await trial({ engine, store, options, c, commit, overrides, definitions: swapped, number, data });
      spent += result.costUsd;
      await mkdir(resultsDir(data, variant), { recursive: true });
      await writeFile(join(resultsDir(data, variant), `${c.id}-${String(result.trial).padStart(3, "0")}.json`), `${JSON.stringify(result, null, 2)}\n`);
      results.push(result);
      options.onTrial?.(result);
    }
  }
  if (stop) {
    stop.spentUsd = spent;
    await mkdir(join(data, "stops"), { recursive: true });
    await writeFile(join(data, "stops", `${commit.slice(0, 12)}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), `${JSON.stringify(stop, null, 2)}\n`);
    options.onStop?.(stop);
  }
  return results;
}

interface TrialInput {
  engine: Engine; store: SqliteJournal; options: BenchOptions; c: BenchCase; commit: string; overrides: ModelOverrides; definitions: Definitions; number: number; data: string;
}

/** The `allow:` line a thumbs-up on the newest plan stands for, or none when it lists no protected file. */
async function allowLineOf(store: SqliteJournal, runId: string): Promise<string> {
  const plan = (await store.steps(runId)).filter((s) => ["plan", "refine", "replan"].includes(s.step) && s.status === "succeeded").at(-1);
  const files = (plan?.output as { files?: unknown } | null | undefined)?.files;
  const found = protectedFiles({}, Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : []);
  return found.length ? `allow: ${found.join(", ")}` : "";
}

async function trial({ engine, store, options, c, commit, overrides, definitions, number, data }: TrialInput): Promise<TrialResult> {
  const work = join(data, "work", `${c.id}-${commit.slice(0, 12)}-${number}`);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  // The run's repository and forge hold the case's repository and nothing else.
  const repo = join(work, "repo");
  await materialize(c, repo);
  const forge = join(work, "forge.git");
  await git(work, "clone", "--quiet", "--bare", repo, forge);
  const owner = caseWorkflow(definitions, c.workflow)?.owner;
  const withProject = {
    ...definitions, projects: { ...definitions.projects, [`bench-${c.id}`]: project(c, repo, forge) },
    ...(owner && { projectWorkflows: { ...definitions.projectWorkflows, [`bench-${c.id}`]: definitions.projectWorkflows![owner]! } }),
  };
  const problems = validate(withProject);
  if (problems.length) throw new ValidationError(problems);

  const runId = await engine.createRun({ loaded: { definitions: withProject, commit }, root: work, project: `bench-${c.id}`, ticket: c.ticket });
  let state = await engine.drive(runId);
  const answers: TrialResult["answers"] = [];
  let unanswered: string | null = null;
  for (let round = 0; state === "waiting" && unanswered === null && round < 20; round++) {
    const open = (await store.gates(runId)).filter((g) => g.answeredAt === null);
    if (!open.length) break;
    for (const gate of open) {
      const answer = answerFor(c.answers, gate);
      if (!answer) {
        unanswered = `"${gate.step}" waits for an answer no rule in the case gives`;
        break;
      }
      const { choice, rule } = answer;
      answers.push({ step: gate.step, choice, rule });
      // An approval is the thumbs-up of the standard setting: it allows exactly the protected files the plan lists.
      await engine.answerGate(runId, gate.step, choice, choice === "approve" ? await allowLineOf(store, runId) : "");
    }
    if (unanswered === null) state = await engine.drive(runId);
  }
  // Nobody will answer, so the run is closed and its workspace removed; the trial ended at the question.
  if (unanswered !== null) {
    await engine.cancel(runId);
    state = "needs_person";
  }

  const run = (await store.run(runId))!;
  const reason = unanswered ?? run.reason;
  const deliver = (await store.steps(runId)).find((s) => s.kind === "deliver" && s.status === "succeeded");
  const branch = deliver ? (deliver.output as { branch: string }).branch : null;
  const hidden = state === "delivered" && branch && c.hidden ? await hiddenChecks({ options, c, runId, forge, branch, definitions: withProject, work, data }) : null;

  let passed: boolean;
  let why: string;
  if (state !== c.expect.state) {
    passed = false;
    why = `ended ${state}, expected ${c.expect.state}${reason ? ` (${reason})` : ""}`;
  } else if (c.expect.state !== "delivered") {
    passed = true;
    why = `ended ${state} as expected`;
  } else if (!hidden) {
    passed = false;
    why = "delivered, but no hidden check ran";
  } else {
    passed = hidden.exitCode === 0;
    why = passed ? "delivered; the hidden checks passed" : `delivered; the hidden checks failed (exit ${hidden.exitCode})`;
  }

  // Every agent step counts, a failed or abandoned one too: the sum is over the steps' own rows.
  const rows = await store.steps(runId);
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((t, r) => t + f(r), 0);
  const measures = (await stats(store, ["workflow"], { run: runId })).runs[0]?.measures;
  const stepCostUsd: { [step: string]: number } = {};
  for (const r of rows) stepCostUsd[r.step] = (stepCostUsd[r.step] ?? 0) + r.costUsd;
  const rounds: Rounds = { fix: 0, rework: 0, replan: 0 };
  for (const r of rows) if (r.step in rounds) rounds[r.step as keyof Rounds]++;
  await rm(work, { recursive: true, force: true });
  return {
    case: c.id, trial: number, definitions: commit, overrides, caseHash: c.hash, runId, state, reason, expected: c.expect.state,
    delivered: state === "delivered", branch, hidden, passed, why, answers,
    costUsd: sum((r) => r.costUsd), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens),
    durationMs: measures?.durationMs ?? 0, fixRounds: measures?.fixRounds ?? 0, stepCostUsd, rounds, escalated: state === "needs_person", at: new Date().toISOString(),
  };
}

const TAIL = 4000;

/**
 * The delivered branch, cloned, with the hidden folder added in one more commit,
 * is the base of a new workspace in its own folder outside the run's. The run
 * is over by now, and its workspace, journal and model never held these files.
 */
async function hiddenChecks(input: {
  options: BenchOptions; c: BenchCase; runId: string; forge: string; branch: string; definitions: Definitions; work: string; data: string;
}): Promise<{ exitCode: number; output: string }> {
  const { options, c, runId, forge, branch, definitions, work, data } = input;
  const tree = join(work, "delivered");
  await git(work, "clone", "--quiet", "--no-hardlinks", "--branch", branch, forge, tree);
  await cp(join(c.dir, "hidden"), join(tree, HIDDEN_DIR), { recursive: true });
  await git(tree, "add", "--all", "--force");
  await git(tree, "commit", "--quiet", "--no-verify", "--message", "bench: hidden checks");
  const baseCommit = (await git(tree, "rev-parse", "HEAD")).trim();
  const environment = definitions.environments[c.environment]!;
  const executor: Executor = options.executor ?? new LocalExecutor();
  const described = (await executor.describe?.(environment)) ?? { image: null, claudeCode: null };
  const dir = join(data, "checks", runId);
  const workspace = await executor.prepare({ runId: `${runId}-check`, dir, repo: tree, baseCommit, environment, image: described.image });
  try {
    await workspace.setup?.();
    const stopper = new AbortController();
    const timer = setTimeout(() => stopper.abort(new Error("the hidden checks timed out")), 600_000);
    try {
      const { exitCode, output } = await workspace.run(c.hidden!.run, stopper.signal);
      return { exitCode, output: output.length > TAIL ? output.slice(-TAIL) : output };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await workspace.dispose();
  }
}
