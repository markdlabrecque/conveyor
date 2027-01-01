// A bench case is a folder in factory/bench: the ticket, the repository at a pinned
// base commit, the end state a run should reach and the hidden checks. The hidden
// folder is read here only to be hashed and, after a run has ended, to be put on
// the delivered tree in a fresh workspace. It is never given to a run. The fixtures folder beside the cases holds what
// they need that no factory ships, such as bench-only environments, and is not a case.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { benchHome, FIXTURES } from "./factory.ts";
import { parseTicket, type BrowserSettings, type EndState, type GateCommand, type Ticket } from "@conveyor/kernel";

/**
 * The answer a case gives a human gate: the first rule for the step whose pattern matches the question.
 * `text` is the person's words: the answer to a clarify question, or the reason a plan is rejected. A rule with
 * `visit` answers only that visit of the step, so a first rejection and a later approval can both be given.
 */
export interface AnswerRule { step: string; match?: string; choice: string; text?: string; visit?: number }

export interface Source {
  /** Where git fetches the repository from. Never holds a credential: git's own sign-in answers. */
  url: string;
  /** The journal run the ticket came from, and the commit the delivered change ended as. */
  run: string;
  solution: string;
  /** Paths the check is about; the wrong solution is the delivered change without them. */
  leaveOut: string[];
}

export interface BenchCase {
  id: string;
  kind: string;
  ticket: Ticket;
  /** The commit the case's repository is made at. It is the same on every computer. */
  base: string;
  /**
   * A case made from a real delivered ticket has no `repo` folder: the repository stays outside Conveyor's own, and this
   * names where its base commit is fetched from. `solution` is the commit the delivered change ended as, which is what the
   * hidden check was written from, and `leaveOut` the files of it that a wrong solution lacks.
   */
  source?: Source;
  gates: GateCommand[];
  expect: { state: EndState };
  answers: AnswerRule[];
  /** Runs in a fresh workspace on the delivered tree, with the hidden folder at .bench-hidden. */
  hidden?: { run: string };
  /** The agents the journal must show ran, such as "mender". A trial where one did not run has not tested that role and fails. */
  reaches: string[];
  /**
   * The target branch moves once, right after the first finished call of this agent: the files of the case's `move`
   * folder are committed on it, as another person's work that lands while the run is under way.
   */
  moves?: { after: string };
  /** How the project's app is started and photographed, for a case in a workflow with a browser step. */
  browser?: BrowserSettings;
  /**
   * The ticket revises a change request that was delivered: the case's repository is that branch, its tip is the base
   * commit, and the run is the `round`th revision of it. The ticket must name the branch.
   */
  revise?: { round: number };
  environment: string;
  workflow: string;
  /** The case's folder. */
  dir: string;
  /** Changes when the ticket, the repository or the hidden checks do. */
  hash: string;
}

export const HIDDEN_DIR = ".bench-hidden";
const STATES = ["delivered", "needs_person", "failed", "cancelled"];

export const benchDir = (factory: string) => join(benchHome(factory), "factory", "bench");

async function files(dir: string, top = true): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    // The starts hold the role harness's data; they are hashed with their own start, not with the case's run.
    if (top && entry.name === "starts" && entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path, false)));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

async function hashCase(dir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const path of await files(dir)) hash.update(`${relative(dir, path)}\0`).update(await readFile(path)).update("\0");
  return hash.digest("hex");
}

const SHA = /^[0-9a-f]{40}$/;

/** The case's `source`, or undefined for a case whose repository is the `repo` folder; a case is one or the other. */
function parseSource(raw: any, where: string, hasRepo: boolean): Source | undefined {
  if (!raw.source) {
    if (!hasRepo) throw new Error(`${where}/repo is missing`);
    return undefined;
  }
  if (hasRepo) throw new Error(`${where}: a case with a source keeps no repo folder; its repository is fetched`);
  const s = raw.source;
  if (typeof s.url !== "string" || !s.url.trim()) throw new Error(`${where}/case.json: source.url names where the repository is fetched from`);
  if (/\/\/[^/@\s]*@/.test(s.url)) throw new Error(`${where}/case.json: source.url holds a credential; git's own sign-in answers for it`);
  if (!SHA.test(String(raw.base ?? ""))) throw new Error(`${where}/case.json: a case with a source pins its base as a full commit id`);
  if (!SHA.test(String(s.solution ?? ""))) throw new Error(`${where}/case.json: source.solution is the full commit id the delivered change ended as`);
  if (typeof s.run !== "string" || !s.run) throw new Error(`${where}/case.json: source.run names the journal run the ticket came from`);
  const leaveOut: unknown = s.leaveOut ?? [];
  if (!Array.isArray(leaveOut) || leaveOut.some((p) => typeof p !== "string" || !p)) throw new Error(`${where}/case.json: source.leaveOut is a list of paths`);
  return { url: s.url, run: s.run, solution: s.solution, leaveOut: leaveOut as string[] };
}

export async function loadCases(factory: string): Promise<BenchCase[]> {
  const root = benchDir(factory);
  if (!existsSync(root)) throw new Error(`no cases: ${root} does not exist`);
  const cases: BenchCase[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== FIXTURES).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = join(root, entry.name);
    const where = `factory/bench/${entry.name}`;
    const raw = JSON.parse(await readFile(join(dir, "case.json"), "utf8").catch(() => {
      throw new Error(`${where}/case.json is missing`);
    }));
    if (raw.id !== entry.name) throw new Error(`${where}/case.json: id must be "${entry.name}"`);
    if (!STATES.includes(raw.expect?.state)) throw new Error(`${where}/case.json: expect.state must be one of ${STATES.join(", ")}`);
    if (!Array.isArray(raw.gates) || !raw.gates.length) throw new Error(`${where}/case.json: gates must name at least one gate`);
    const source = parseSource(raw, where, existsSync(join(dir, "repo")));
    if (raw.expect.state === "delivered" && (!raw.hidden?.run || !existsSync(join(dir, "hidden")))) {
      throw new Error(`${where}: a case that expects a delivery needs hidden.run and a hidden folder`);
    }
    const rules: unknown[] = raw.answers ?? [];
    for (const [n, rule] of rules.entries()) {
      const r = rule as AnswerRule;
      if (typeof r?.step !== "string" || typeof r.choice !== "string") throw new Error(`${where}/case.json: answers[${n}] needs a step and a choice`);
      if (r.choice !== "approve" && (typeof r.text !== "string" || !r.text.trim())) throw new Error(`${where}/case.json: answers[${n}] chooses "${r.choice}" and needs the text a person would say`);
      if (r.visit !== undefined && (!Number.isInteger(r.visit) || r.visit < 1)) throw new Error(`${where}/case.json: answers[${n}].visit must be a whole number from 1`);
    }
    const reaches: unknown = raw.reaches ?? [];
    if (!Array.isArray(reaches) || reaches.some((a) => typeof a !== "string")) throw new Error(`${where}/case.json: reaches must be a list of agent names`);
    if (raw.moves && (typeof raw.moves.after !== "string" || !existsSync(join(dir, "move")))) {
      throw new Error(`${where}: moves needs "after" naming an agent and a move folder`);
    }
    if (raw.revise && (!Number.isInteger(raw.revise.round) || typeof raw.ticket?.branch !== "string")) {
      throw new Error(`${where}/case.json: revise needs a round, and the ticket must name its branch`);
    }
    cases.push({
      id: entry.name, kind: String(raw.kind ?? ""), ticket: parseTicket(raw.ticket), base: String(raw.base ?? ""),
      gates: raw.gates, expect: { state: raw.expect.state }, answers: rules as AnswerRule[],
      ...(raw.hidden && { hidden: { run: String(raw.hidden.run) } }), reaches: reaches as string[],
      ...(raw.moves && { moves: { after: raw.moves.after } }), ...(raw.browser && { browser: raw.browser }),
      ...(raw.revise && { revise: { round: raw.revise.round } }), ...(source && { source }),
      environment: raw.environment ?? "node-24", workflow: raw.workflow ?? "ticket-to-merge-request",
      dir, hash: await hashCase(dir),
    });
  }
  return cases;
}

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
      cwd, env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => (error ? reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`)) : resolve(stdout.trim())));
  });
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "Foundry bench", GIT_AUTHOR_EMAIL: "bench@localhost", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Foundry bench", GIT_COMMITTER_EMAIL: "bench@localhost", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** Makes the case's repository in `dest` as one commit with a fixed author and date, and returns that commit. */
export async function makeRepository(c: Pick<BenchCase, "dir" | "id">, dest: string): Promise<string> {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  await cp(join(c.dir, "repo"), dest, { recursive: true });
  await run(dest, ["init", "--quiet", "--initial-branch=main"]);
  await run(dest, ["add", "--all"]);
  await run(dest, ["commit", "--quiet", "--message", `bench: ${c.id}`], IDENTITY);
  return run(dest, ["rev-parse", "HEAD"]);
}

/** The folder a bench keeps the fetched repositories of its real cases in. */
export const sourcesDir = (data: string) => join(data, "sources");

const sourceSlug = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 16);

/**
 * The case's remote, fetched into the bench data folder, which holds the commit afterwards; its path. A commit already
 * there is never fetched again. The commit is asked for by name first, which hosts allow for commits on a branch, and
 * the branches are fetched whole when the host refuses.
 */
export async function fetchSource(c: Pick<BenchCase, "id" | "source">, data: string, commit: string): Promise<string> {
  const source = c.source!;
  const bare = join(sourcesDir(data), `${sourceSlug(source.url)}.git`);
  const has = () => run(bare, ["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false);
  if (!existsSync(bare)) {
    await mkdir(bare, { recursive: true });
    await run(bare, ["init", "--quiet", "--bare"]);
  }
  if (await has()) return bare;
  let failure = "";
  for (const refspec of [[commit], ["+refs/heads/*:refs/remotes/origin/*", "+refs/pull/*/head:refs/remotes/pull/*", "+refs/merge-requests/*/head:refs/remotes/mr/*"]]) {
    try {
      await run(bare, ["fetch", "--quiet", "--no-tags", source.url, ...refspec], { GIT_TERMINAL_PROMPT: "0" });
    } catch (error) {
      failure = (error as Error).message;
    }
    if (await has()) return bare;
  }
  throw new Error(`case ${c.id}: commit ${commit.slice(0, 12)} is not in ${source.url}${failure ? ` (${failure})` : ""}`);
}

/**
 * The case's repository at its pinned base commit; throws when the files no longer make that commit. A case with a
 * source needs the bench data folder, where its repository is fetched once and then reused.
 */
export async function materialize(c: BenchCase, dest: string, data?: string): Promise<string> {
  if (!c.source) {
    const made = await makeRepository(c, dest);
    if (made !== c.base) throw new Error(`case ${c.id}: its repository makes commit ${made.slice(0, 12)}, not the pinned ${c.base.slice(0, 12) || "(none)"}; run convey bench pin`);
    return made;
  }
  if (!data) throw new Error(`case ${c.id}: its repository is fetched into the bench data folder, which was not given`);
  return checkout(c, await fetchSource(c, data, c.base), dest, c.base);
}

/** A repository of one fresh branch, `main`, at a commit of the fetched source. */
export async function checkout(c: Pick<BenchCase, "id">, bare: string, dest: string, commit: string): Promise<string> {
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  await run(dest, ["init", "--quiet", "--initial-branch=main"]);
  await run(dest, ["fetch", "--quiet", "--no-tags", bare, commit]);
  await run(dest, ["checkout", "--quiet", "-B", "main", commit]);
  const head = await run(dest, ["rev-parse", "HEAD"]);
  if (head !== commit) throw new Error(`case ${c.id}: checked out ${head.slice(0, 12)}, not ${commit.slice(0, 12)}`);
  return head;
}

/** Writes each case's base commit into its case.json. Returns the cases whose pin changed. */
export async function pinCases(factory: string, scratch: string): Promise<string[]> {
  const changed: string[] = [];
  for (const c of (await loadCases(factory)).filter((x) => !x.source)) {
    const base = await makeRepository(c, join(scratch, c.id));
    if (base === c.base) continue;
    const path = join(c.dir, "case.json");
    const raw = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...raw, base }, null, 2)}\n`);
    changed.push(c.id);
  }
  return changed;
}

/** Commits the case's `move` folder on the repository's branch, as the work of someone else; returns the new commit. */
export async function moveTarget(c: Pick<BenchCase, "dir" | "id">, repo: string): Promise<string> {
  await cp(join(c.dir, "move"), repo, { recursive: true });
  await run(repo, ["add", "--all"]);
  await run(repo, ["commit", "--quiet", "--message", `bench: ${c.id}, the target branch moves`], IDENTITY);
  return run(repo, ["rev-parse", "HEAD"]);
}
