// A start is a fixed place in a case from which one role is measured: factory/bench/<case>/starts/<name>/start.json.
// It names the measured call (the agent and which of its calls), the outputs played for every earlier agent call, a
// `files/<agent>-<visit>` folder for each played call that writes, a hidden check, and the pin of the measured call's
// input. The hidden files are read only after the measured call has ended, as a case's are.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { hashOf, type Json } from "@conveyor/kernel";
import type { BenchCase } from "../cases.ts";
import type { Expects } from "./expects.ts";
import { KINDS, SEVERITIES, type Label } from "../review/set.ts";
import type { BrowserCheck } from "./browse.ts";

/** The roles whose result is files in the step's commit; every other role's result is its structured output. */
export const WRITING_ROLES = ["implementer", "fixer", "mender", "reviser"];

export interface StartDef {
  role: string;
  /** The call that goes to the model under test: the `visit`th finished call of the agent, counted from 1. */
  measured: { agent: string; visit: number };
  /** The output of each earlier agent call. A call that writes files also has a `files/<agent>-<visit>` folder. */
  played: { agent: string; visit: number; output: Json }[];
  /**
   * `run` is a command run in a fresh workspace on the step's commit, with `.bench-hidden` holding the start's `hidden`
   * folder, and for a reading role the step's output as `.bench-hidden/output.json`. `caseHidden` adds the case's own
   * hidden folder. `faults` scores a reader's blocking findings with catches(): each fault must be named by one.
   * `expects` scores a planning role's answer against data, with no command. `browser` runs the checks the answer holds in
   * the executor's browser on versions of the page, and needs the case's `browser` settings; `run` may go with it.
   */
  check: { run?: string; caseHidden?: boolean; faults?: Label[]; expects?: Expects; browser?: BrowserCheck };
  /** The hash of the measured call's input without its definition; a trial whose input hashes otherwise is void. */
  input?: string;
}

export interface Start extends StartDef {
  /** `<case>/<name>`. */
  id: string;
  name: string;
  case: BenchCase;
  dir: string;
  /** Changes with the case or any file of the start but its examples and its pin: a result for another hash is not comparable. */
  hash: string;
}

export const startsDir = (c: Pick<BenchCase, "dir">) => join(c.dir, "starts");
export const writes = (role: string) => WRITING_ROLES.includes(role);

/**
 * What differs from one run of a tree to the next and is not what a role works from: a gate's own words, which hold
 * timings and folders, and the commit a step's work was checkpointed as, which carries the time it was made. A gate's exit
 * code, the tests that failed and the files it names stay, as does the target branch's commit. A browser step's `head` is
 * the commit of the step before it, made with the time of the run. A failed check's message holds Playwright's call log, whose
 * "9 × locator resolved to" counts the polls that fit in the check's wait, which a busy computer lowers.
 */
const POLLS = /\b\d+ × /g;
const withoutNoise = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withoutNoise);
  if (value && typeof value === "object") {
    const gateResult = "exitCode" in value && "name" in value;
    const merge = "moved" in value && "target" in value && "from" in value;
    const browsed = "outcome" in value && typeof (value as { head?: unknown }).head === "string";
    return Object.fromEntries(Object.entries(value).filter(([k]) => !(gateResult && k === "output") && !(merge && k === "from") && !(browsed && k === "head")).map(([k, v]) => [k, k === "message" && typeof v === "string" ? v.replace(POLLS, "N × ") : withoutNoise(v)]));
  }
  return value;
};

/** What the pin hashes: the measured call's input as the engine built it, but not the agent's definition, which is what a bench changes. */
export const pinOf = (input: { [k: string]: Json }): string => {
  const { definition: _definition, ...rest } = input;
  return hashOf(withoutNoise(rest));
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [])).sort();
}

function hashStart(c: BenchCase, dir: string, def: StartDef): string {
  const hash = createHash("sha256").update(c.hash).update("\0");
  const { input: _pin, ...own } = def;
  hash.update(hashOf(own as unknown as Json)).update("\0");
  for (const path of walk(dir)) {
    const name = relative(dir, path);
    if (name === "start.json" || name.startsWith("examples/")) continue;
    hash.update(`${name}\0`).update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}

function validate(def: StartDef, where: string, c: BenchCase, dir: string): void {
  const bad = (why: string) => { throw new Error(`${where}: ${why}`); };
  if (typeof def.role !== "string" || !def.role) bad("role must name an agent");
  if (typeof def.measured?.agent !== "string" || !Number.isInteger(def.measured.visit) || def.measured.visit < 1) bad("measured needs an agent and a visit from 1");
  if (def.measured.agent !== def.role) bad(`role ${def.role} must be the measured agent, ${def.measured.agent}`);
  if (!Array.isArray(def.played)) bad("played must list the earlier agent calls");
  const seen = new Set<string>();
  for (const call of def.played) {
    if (typeof call.agent !== "string" || !Number.isInteger(call.visit) || call.visit < 1 || call.output === undefined) bad("a played call needs an agent, a visit from 1 and an output");
    const key = `${call.agent}#${call.visit}`;
    if (seen.has(key)) bad(`call ${key} is played twice`);
    seen.add(key);
    if (call.agent === def.measured.agent && call.visit === def.measured.visit) bad(`the measured call ${key} is also played`);
  }
  if (def.input !== undefined && !/^[0-9a-f]{64}$/.test(def.input)) bad("input must be a SHA-256 in hex");
  const check = def.check;
  if (!check || (!check.run && !check.faults && !check.expects && !check.browser)) bad("check needs a run command, or faults, expects or browser for a reader");
  if (check.browser) {
    if (writes(def.role)) bad("a writing role is checked by a command on its commit, not by browser");
    if (!c.browser) bad("check.browser needs the case's browser settings");
    if (!Array.isArray(check.browser.pages) || !check.browser.pages.length) bad("check.browser.pages must list the versions of the page");
    const names = new Set<string>();
    for (const p of check.browser.pages) {
      if (typeof p.name !== "string" || !p.name || names.has(p.name)) bad("each page of check.browser needs its own name");
      names.add(p.name);
      if (p.expect !== "pass" && p.expect !== "fail") bad(`page ${p.name} must expect pass or fail`);
      if (p.files !== undefined && !existsSync(join(dir, p.files))) bad(`page ${p.name}: ${p.files} is not a folder of the start`);
    }
  }
  if (check.expects) {
    if (writes(def.role)) bad("a writing role is checked by a command on its commit, not by expects");
    if (typeof check.expects.asks !== "boolean") bad("expects.asks must say whether the answer asks a question");
  }
  if (check.faults) {
    if (writes(def.role)) bad("a writing role is checked by a command on its commit, not by faults");
    for (const f of check.faults) {
      if (!f.file || !KINDS.includes(f.kind) || !SEVERITIES.includes(f.severity)) bad("a fault names a file, a kind and a severity");
    }
  }
  if (writes(def.role) && !check.run) bad("a writing role needs a check command");
  if (check.run && !check.caseHidden && !existsSync(join(dir, "hidden"))) bad("check.run needs the start's hidden folder, or caseHidden");
  if (check.caseHidden && !existsSync(join(c.dir, "hidden"))) bad("caseHidden needs the case's hidden folder");
}

export async function loadStarts(cases: BenchCase[]): Promise<Start[]> {
  const starts: Start[] = [];
  for (const c of cases) {
    const root = startsDir(c);
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory()).sort()) {
      const dir = join(root, name);
      const where = `factory/bench/${c.id}/starts/${name}/start.json`;
      const def: StartDef = JSON.parse(await readFile(join(dir, "start.json"), "utf8").catch(() => { throw new Error(`${where} is missing`); }));
      validate(def, where, c, dir);
      starts.push({ ...def, id: `${c.id}/${name}`, name, case: c, dir, hash: hashStart(c, dir, def) });
    }
  }
  return starts;
}

/** Writes each start's pin into its start.json; the pin of a start that has one already is replaced. */
export async function writePin(start: Start, input: string): Promise<boolean> {
  const path = join(start.dir, "start.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  if (raw.input === input) return false;
  await writeFile(path, `${JSON.stringify({ ...raw, input }, null, 2)}\n`);
  return true;
}
