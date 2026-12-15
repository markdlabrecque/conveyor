// A bench case is a folder in factory/bench: the ticket, the repository at a pinned
// base commit, the end state a run should reach and the hidden checks. The hidden
// folder is read here only to be hashed and, after a run has ended, to be put on
// the delivered tree in a fresh workspace. It is never given to a run.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { parseTicket, type EndState, type GateCommand, type Ticket } from "@foundry/kernel";

/** The answer a case gives a human gate: the first rule for the step whose pattern matches the question. */
export interface AnswerRule { step: string; match?: string; choice: string }

export interface BenchCase {
  id: string;
  kind: string;
  ticket: Ticket;
  /** The commit the case's repository is made at. It is the same on every computer. */
  base: string;
  gates: GateCommand[];
  expect: { state: EndState };
  answers: AnswerRule[];
  /** Runs in a fresh workspace on the delivered tree, with the hidden folder at .bench-hidden. */
  hidden?: { run: string };
  environment: string;
  workflow: string;
  /** The case's folder. */
  dir: string;
  /** Changes when the ticket, the repository or the hidden checks do. */
  hash: string;
}

export const HIDDEN_DIR = ".bench-hidden";
const STATES = ["delivered", "needs_person", "failed", "cancelled"];

export const benchDir = (factory: string) => join(factory, "factory", "bench");

async function files(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

async function hashCase(dir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const path of await files(dir)) hash.update(`${relative(dir, path)}\0`).update(await readFile(path)).update("\0");
  return hash.digest("hex");
}

export async function loadCases(factory: string): Promise<BenchCase[]> {
  const root = benchDir(factory);
  if (!existsSync(root)) throw new Error(`no cases: ${root} does not exist`);
  const cases: BenchCase[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = join(root, entry.name);
    const where = `factory/bench/${entry.name}`;
    const raw = JSON.parse(await readFile(join(dir, "case.json"), "utf8").catch(() => {
      throw new Error(`${where}/case.json is missing`);
    }));
    if (raw.id !== entry.name) throw new Error(`${where}/case.json: id must be "${entry.name}"`);
    if (!STATES.includes(raw.expect?.state)) throw new Error(`${where}/case.json: expect.state must be one of ${STATES.join(", ")}`);
    if (!Array.isArray(raw.gates) || !raw.gates.length) throw new Error(`${where}/case.json: gates must name at least one gate`);
    if (!existsSync(join(dir, "repo"))) throw new Error(`${where}/repo is missing`);
    if (raw.expect.state === "delivered" && (!raw.hidden?.run || !existsSync(join(dir, "hidden")))) {
      throw new Error(`${where}: a case that expects a delivery needs hidden.run and a hidden folder`);
    }
    cases.push({
      id: entry.name, kind: String(raw.kind ?? ""), ticket: parseTicket(raw.ticket), base: String(raw.base ?? ""),
      gates: raw.gates, expect: { state: raw.expect.state }, answers: raw.answers ?? [],
      ...(raw.hidden && { hidden: { run: String(raw.hidden.run) } }),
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

/** The case's repository at its pinned base commit; throws when the files no longer make that commit. */
export async function materialize(c: BenchCase, dest: string): Promise<string> {
  const made = await makeRepository(c, dest);
  if (made !== c.base) throw new Error(`case ${c.id}: its repository makes commit ${made.slice(0, 12)}, not the pinned ${c.base.slice(0, 12) || "(none)"}; run foundry bench pin`);
  return made;
}

/** Writes each case's base commit into its case.json. Returns the cases whose pin changed. */
export async function pinCases(factory: string, scratch: string): Promise<string[]> {
  const changed: string[] = [];
  for (const c of await loadCases(factory)) {
    const base = await makeRepository(c, join(scratch, c.id));
    if (base === c.base) continue;
    const path = join(c.dir, "case.json");
    const raw = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...raw, base }, null, 2)}\n`);
    changed.push(c.id);
  }
  return changed;
}
