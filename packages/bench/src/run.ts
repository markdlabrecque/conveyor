// Runs each case through the normal engine, against a forge of its own, with the
// model answering for the agents and the case's rule answering the human gates.
// The hidden checks run only after the run has ended, in a fresh workspace made
// from the delivered tree, with the hidden files added in a commit the run never saw.
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  byEitherName,
  allowLine, DIAGNOSER, Engine, git, listedProtected, LocalExecutor, SqliteJournal, standing, stats, validate, ValidationError,
  type AgentBackend, type Definitions, type EndState, type Executor, type Project, type RunState, type Ticket, type Workspace,
} from "@conveyor/kernel";
import { branchOf, LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { HIDDEN_DIR, loadCases, materialize, moveTarget, type AnswerRule, type BenchCase } from "./cases.ts";
import { caseWorkflow } from "./cost.ts";
import { benchDefinitions } from "./factory.ts";
import { readTrials, runLedger, type VoidOutcome, type Voided } from "./ledger.ts";
import { variantKey, variantSlug, withModels, type ModelOverrides } from "./models.ts";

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
  answers: { step: string; choice: string; rule: number | null; text?: string }[];
  /** The agents that ran, by name, in the order each first ran: the journal's steps, and the second look of a browser check, which has no step of its own. */
  agents: string[];
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  fixRounds: number;
  /** Cost of each step that ran, by step name, failed tries too. Results saved before it existed lack it. */
  stepCostUsd?: { [step: string]: number };
  /** Runs of the steps that redo work: a failed gate's fix, a blocking review's rework, a rejected plan's replan. */
  rounds?: Rounds;
  at: string;
}

export interface Rounds { fix: number; rework: number; replan: number }

export interface BenchOptions {
  /** The git repository holding factory/ and factory/bench/. */
  factory: string;
  /** The folder this bench keeps its journal, runs and results in. */
  data: string;
  /** Where refetchable checkouts and each trial's working copies go, kept out of `data`; `data` when absent. */
  scratch?: string;
  definitions?: string;
  /** The folder whose factories/ holds saved plain folder versions, for `definitions` and for saving the version run. */
  versions?: string;
  /** Models swapped in for agents by role, for this run only. */
  models?: ModelOverrides;
  trials: number;
  /** `trials` is the total wanted of each case as it is now: only the missing ones run. Without it `trials` more are added. */
  fill?: boolean;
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
  /** A trial parked by a usage limit or an outage: void, never saved or scored. Its `id` is the case. */
  onVoid?: (result: Voided) => void;
  /** Called once when a void trial stopped the run: no further trial starts. */
  onHalt?: (reason: string) => void;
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
  return (await Promise.all(commits.map((c) => readTrials<TrialResult>(resultsDir(data, c))))).flat();
}

/** Whether a saved result is scored: one an older bench saved of a run a usage limit or an outage parked is read, never counted. */
export const countsAsTrial = (r: TrialResult) => r.state !== "parked";

/**
 * The choice a case gives a gate, the words that go with it and the rule that gave it. A gate no rule covers is
 * rejected, with no reason; one that cannot be, such as a plan's question, gets null: the bench makes up no answer,
 * and the run needs a person.
 */
export function answerFor(rules: AnswerRule[], gate: { step: string; visit?: number; question: string; choices: string[] }): { choice: string; rule: number | null; text?: string } | null {
  const index = rules.findIndex((r) => r.step === gate.step && gate.choices.includes(r.choice)
    && (r.visit === undefined || r.visit === gate.visit) && (r.match === undefined || new RegExp(r.match).test(gate.question)));
  if (index >= 0) return { choice: rules[index]!.choice, rule: index, ...(rules[index]!.text !== undefined && { text: rules[index]!.text }) };
  return gate.choices.includes("reject") ? { choice: "reject", rule: null } : null;
}

export const project = (c: BenchCase, repo: string, forge: string): Project => ({
  type: "project", id: `bench-${c.id}`, repo, branch: "main", tracker: { kind: "local", path: forge },
  environment: c.environment, gates: c.gates, workflow: c.workflow, ...(c.browser && { browser: c.browser }),
});

/**
 * The model, watched: the agents that were called are written down by name, and the case's target branch moves once,
 * right after the first call of the agent it names has finished.
 */
export function watched(inner: AgentBackend, c: BenchCase, repo: string, agents: string[]): AgentBackend {
  let moved = false;
  return {
    async run(request) {
      if (!agents.includes(request.agent.name)) agents.push(request.agent.name);
      const done = await inner.run(request);
      if (c.moves && !moved && request.agent.name === c.moves.after) {
        moved = true;
        await moveTarget(c, repo);
      }
      return done;
    },
  };
}

export async function runBench(options: BenchOptions): Promise<TrialResult[]> {
  const data = join(options.data);
  const scratch = options.scratch ?? data;
  await mkdir(data, { recursive: true });
  const all = await loadCases(options.factory);
  const wanted = options.cases ?? all.map((c) => c.id);
  const unknown = wanted.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`no case named ${unknown.join(", ")}; the cases are ${all.map((c) => c.id).join(", ")}`);
  const cases = all.filter((c) => wanted.includes(c.id));
  const loaded = await benchDefinitions({ ...options, save: true });
  if (!loaded.commit) throw new Error("a bench run needs definitions at a commit");
  const commit = loaded.commit;
  const overrides = options.models ?? {};
  const variant = variantKey(commit, overrides);
  const swapped = withModels(loaded.definitions, overrides);

  const store = new SqliteJournal(join(data, "journal.sqlite"));
  // One engine serves every trial; each trial puts its own watch on the model.
  const watch: { current: AgentBackend } = { current: options.agent };
  const engine = new Engine({
    store, dataDir: data,
    backends: { agent: { run: (request) => watch.current.run(request) }, deliver: new TicketDeliverer((p) => new LocalForge(p.tracker!.path as string)) },
    ...(options.executor && { executor: options.executor }),
    ...(options.warn && { warn: options.warn }),
  });
  const saved = await savedResults(data, variant);
  const ledger = await runLedger({
    slots: cases, saved, keyOf: (r) => ({ id: r.case, hash: r.caseHash, trial: r.trial }), counts: countsAsTrial,
    trials: options.trials, fill: options.fill ?? false, ...(options.stopAtUsd !== undefined && { stopAtUsd: options.stopAtUsd }),
    run: (c, number) => trial({ engine, store, watch, options, c, commit, overrides, definitions: swapped, number, scratch }),
    costOf: (r) => r.costUsd,
    save: async (c, result) => {
      await mkdir(resultsDir(data, variant), { recursive: true });
      await writeFile(join(resultsDir(data, variant), `${c.id}-${String(result.trial).padStart(3, "0")}.json`), `${JSON.stringify(result, null, 2)}\n`);
    },
    ...(options.onTrial && { onTrial: options.onTrial }), ...(options.onVoid && { onVoid: options.onVoid }),
  });
  if (ledger.stop) {
    const stop: BenchStop = { stopAtUsd: ledger.stop.stopAtUsd, spentUsd: ledger.stop.spentUsd, leftOut: ledger.stop.leftOut.map((l) => ({ case: l.id, trial: l.trial })) };
    await mkdir(join(data, "stops"), { recursive: true });
    await writeFile(join(data, "stops", `${variantSlug(commit, overrides)}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), `${JSON.stringify(stop, null, 2)}\n`);
    options.onStop?.(stop);
  }
  if (ledger.halted) options.onHalt?.(ledger.halted);
  return ledger.trials;
}

interface TrialInput {
  engine: Engine; store: SqliteJournal; watch: { current: AgentBackend }; options: BenchOptions; c: BenchCase; commit: string; overrides: ModelOverrides; definitions: Definitions; number: number; scratch: string;
}

/** The `allow:` line a thumbs-up on the newest plan stands for, or none when it lists no protected file. */
async function allowLineOf(store: SqliteJournal, runId: string): Promise<string> {
  const found = listedProtected({}, await store.events(runId));
  return found.length ? allowLine(found) : "";
}

/**
 * Drives a run, giving each human gate the answer the case's rules give, until the run ends or a gate no rule covers.
 * `drive` is the engine's, with whatever stop the caller wants; a run nobody can answer is cancelled and ends needs_person.
 */
export async function driveAnswering(input: {
  engine: Engine; store: SqliteJournal; runId: string; c: BenchCase; drive: (runId: string) => Promise<RunState>;
}): Promise<{ state: RunState; answers: TrialResult["answers"]; unanswered: string | null }> {
  const { engine, store, runId, c } = input;
  let state = await input.drive(runId);
  const answers: TrialResult["answers"] = [];
  let unanswered: string | null = null;
  for (let round = 0; state === "waiting" && unanswered === null && round < 20; round++) {
    const gate = standing(await store.events(runId)).gate;
    if (!gate) break;
    const answer = answerFor(c.answers, gate);
    if (!answer) {
      unanswered = `"${gate.step}" waits for an answer no rule in the case gives`;
      break;
    }
    const { choice, rule } = answer;
    answers.push({ step: gate.step, choice, rule, ...(answer.text !== undefined && { text: answer.text }) });
    // An approval is the thumbs-up of the standard setting: it allows exactly the protected files the plan lists.
    // Any other choice carries its rule's words: the answer to a question, or the reason a plan is rejected.
    await engine.answerGate(runId, gate.step, choice, choice === "approve" ? await allowLineOf(store, runId) : answer.text ?? "");
    state = await input.drive(runId);
  }
  // Nobody will answer, so the run is closed and its workspace removed; the trial ended at the question.
  if (unanswered !== null) {
    await engine.cancel(runId);
    state = "needs_person";
  }
  return { state, answers, unanswered };
}

/** A trial's folder with the case's repository, a bare forge cloned from it, and the definitions with the case's project added. */
export async function setUpWork(c: BenchCase, definitions: Definitions, work: string, data?: string): Promise<{ repo: string; forge: string; withProject: Definitions }> {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  // The run's repository and forge hold the case's repository and nothing else.
  const repo = join(work, "repo");
  await materialize(c, repo, data);
  const forge = join(work, "forge.git");
  await git(work, "clone", "--quiet", "--bare", repo, forge);
  const owner = caseWorkflow(definitions, c.workflow)?.owner;
  // A trial is measured on its steps alone: no diagnoser is asked when it stops.
  const { [DIAGNOSER]: _, ...agents } = definitions.agents;
  const withProject = {
    ...definitions, agents, projects: { ...definitions.projects, [`bench-${c.id}`]: project(c, repo, forge) },
    ...(owner && { projectWorkflows: { ...definitions.projectWorkflows, [`bench-${c.id}`]: definitions.projectWorkflows![owner]! } }),
  };
  const problems = validate(withProject);
  if (problems.length) throw new ValidationError(problems);
  return { repo, forge, withProject };
}

async function trial({ engine, store, watch, options, c, commit, overrides, definitions, number, scratch }: TrialInput): Promise<TrialResult | VoidOutcome> {
  const work = join(scratch, "work", `${c.id}-${variantSlug(commit, overrides)}-${number}`);
  const { repo, forge, withProject } = await setUpWork(c, definitions, work, scratch);

  const agents: string[] = [];
  watch.current = watched(options.agent, c, repo, agents);
  const ticket = c.revise ? await setUpRevision(c, forge, repo) : c.ticket;
  const runId = await engine.createRun({ loaded: { definitions: withProject, commit }, root: work, project: `bench-${c.id}`, ticket });
  const { state, answers, unanswered } = await driveAnswering({ engine, store, runId, c, drive: (id) => engine.drive(id) });

  const run = (await store.run(runId))!;
  // A usage limit or an outage parks the run: that says nothing of the model, and another trial would meet it too.
  if (state === "parked") {
    const costUsd = (await store.steps(runId)).reduce((t, r) => t + r.costUsd, 0);
    await engine.cancel(runId);
    await rm(work, { recursive: true, force: true });
    return { void: run.reason ?? "parked", costUsd, halt: true };
  }
  const reason = unanswered ?? run.reason;
  const deliver = (await store.steps(runId)).find((s) => s.kind === "deliver" && s.status === "succeeded");
  const branch = deliver ? (deliver.output as { branch: string }).branch : null;
  const hidden = state === "delivered" && branch && c.hidden ? await hiddenChecks({ options, c, runId, forge, branch, definitions: withProject, work, scratch }) : null;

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
  // A case that is there to test a role has tested nothing when the journal shows the role never ran.
  const notReached = c.reaches.filter((a) => !agents.includes(a));
  if (passed && notReached.length) {
    passed = false;
    why = `${why}, but the journal shows no run of ${notReached.join(", ")}`;
  }

  // Every agent step counts, a failed or abandoned one too: the sum is over the steps' own rows.
  const rows = await store.steps(runId);
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((t, r) => t + f(r), 0);
  const metrics = (await stats(store, ["workflow"], { run: runId })).runs[0]?.metrics;
  const stepCostUsd: { [step: string]: number } = {};
  for (const r of rows) stepCostUsd[r.step] = (stepCostUsd[r.step] ?? 0) + r.costUsd;
  const rounds: Rounds = { fix: 0, rework: 0, replan: 0 };
  for (const r of rows) if (r.step in rounds) rounds[r.step as keyof Rounds]++;
  await rm(work, { recursive: true, force: true });
  return {
    case: c.id, trial: number, definitions: commit, overrides, caseHash: c.hash, runId, state, reason, expected: c.expect.state,
    delivered: state === "delivered", branch, hidden, passed, why, answers, agents,
    costUsd: sum((r) => r.costUsd), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens),
    durationMs: metrics?.durationMs ?? 0, fixRounds: metrics?.fixRounds ?? 0, stepCostUsd, rounds, at: new Date().toISOString(),
  };
}

/**
 * A change request that was delivered, for a revision to build on: its branch in the forge holds the case's repository,
 * and the request is open. The ticket then says which commit the revision starts from.
 */
export async function setUpRevision(c: BenchCase, forge: string, repo: string): Promise<Ticket> {
  const branch = branchOf(c.ticket);
  await git(repo, "push", "--quiet", forge, `${c.base}:refs/heads/${branch}`);
  await new LocalForge(forge).openChangeRequest({ branch, title: c.ticket.title, key: `bench:${c.id}`, body: "Delivered by an earlier run; people have reviewed it." });
  return { ...c.ticket, revise: { head: c.base, originalBase: c.base, round: c.revise!.round } };
}

const TAIL = 4000;

/**
 * A clone of `from` at `ref`, as the base of a new workspace in its own folder outside the run's: the hidden folders are
 * added in one more commit the run never saw. `body` runs in that workspace; the workspace is gone afterwards.
 */
export async function inFreshWorkspace<T>(input: {
  executor?: Executor; definitions: Definitions; environment: string; from: string; ref: string; hidden: string[]; tree: string; dir: string; runId: string;
  extra?: { [path: string]: string };
}, body: (workspace: Workspace, signal: AbortSignal) => Promise<T>): Promise<T> {
  const { tree } = input;
  await rm(tree, { recursive: true, force: true });
  await mkdir(tree, { recursive: true });
  await git(tree, "init", "--quiet");
  await git(tree, "fetch", "--quiet", "--no-tags", input.from, input.ref);
  await git(tree, "checkout", "--quiet", "--detach", "FETCH_HEAD");
  for (const folder of input.hidden) await cp(folder, join(tree, HIDDEN_DIR), { recursive: true });
  for (const [path, text] of Object.entries(input.extra ?? {})) {
    await mkdir(join(tree, HIDDEN_DIR), { recursive: true });
    await writeFile(join(tree, HIDDEN_DIR, path), text);
  }
  await git(tree, "add", "--all", "--force");
  await git(tree, "-c", "user.name=Conveyor bench", "-c", "user.email=bench@localhost", "commit", "--quiet", "--allow-empty", "--no-verify", "--message", "bench: hidden checks");
  const baseCommit = (await git(tree, "rev-parse", "HEAD")).trim();
  const environment = byEitherName(input.definitions.environments, input.environment)!;
  const executor: Executor = input.executor ?? new LocalExecutor();
  const described = (await executor.describe?.(environment)) ?? { image: null, claudeCode: null };
  const workspace = await executor.prepare({ runId: input.runId, dir: input.dir, repo: tree, baseCommit, environment, image: described.image });
  try {
    await workspace.setup?.();
    const stopper = new AbortController();
    const timer = setTimeout(() => stopper.abort(new Error("the checks timed out")), 600_000);
    try {
      return await body(workspace, stopper.signal);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await workspace.dispose();
  }
}

/**
 * The hidden check of a case on `tree`, a repository whose working files are what is checked: they are committed first,
 * as `inFreshWorkspace` starts from a commit. The check folder is cleared first, as an executor reuses the folder of a
 * run with the same id, and this id is the same on every check of the case.
 */
export async function runHidden(input: {
  executor?: Executor | undefined; c: BenchCase; id: string; tree: string; definitions: Definitions; data: string;
}): Promise<{ exitCode: number; output: string }> {
  const { c, id, tree, definitions, data } = input;
  await git(tree, "add", "--all", "--force");
  await git(tree, "-c", "user.name=Conveyor bench", "-c", "user.email=bench@localhost", "commit", "--quiet", "--allow-empty", "--no-verify", "--message", "bench: tree to check");
  const dir = join(data, "checks", id);
  await rm(dir, { recursive: true, force: true });
  return inFreshWorkspace({
    ...(input.executor && { executor: input.executor }), definitions, environment: c.environment, from: tree, ref: "HEAD",
    hidden: [join(c.dir, "hidden")], tree: `${tree}-hidden`, dir, runId: `${id}-check`,
  }, async (workspace, signal) => {
    const { exitCode, output } = await workspace.run(c.hidden!.run, signal);
    return { exitCode, output: tailOf(output) };
  });
}

export const tailOf = (output: string) => (output.length > TAIL ? output.slice(-TAIL) : output);

/** The delivered branch with the hidden folder added; its check runs after the run has ended. */
async function hiddenChecks(input: {
  options: BenchOptions; c: BenchCase; runId: string; forge: string; branch: string; definitions: Definitions; work: string; scratch: string;
}): Promise<{ exitCode: number; output: string }> {
  const { options, c, runId, forge, branch, definitions, work, scratch } = input;
  return inFreshWorkspace({
    ...(options.executor && { executor: options.executor }), definitions, environment: c.environment, from: forge, ref: branch,
    hidden: [join(c.dir, "hidden")], tree: join(work, "delivered"), dir: join(scratch, "checks", runId), runId: `${runId}-check`,
  }, async (workspace, signal) => {
    const { exitCode, output } = await workspace.run(c.hidden!.run, signal);
    return { exitCode, output: tailOf(output) };
  });
}
