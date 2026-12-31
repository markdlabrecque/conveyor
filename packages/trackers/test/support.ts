// The sample project with this repository's own factory/, made on disk with real git.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parseTicket, type AgentBackend, type Json, type Ticket, type Workspace } from "@conveyor/kernel";
import { sample } from "../../../examples/setup.mjs";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

export { commitAll, git, write };

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** The workflow line of the pilot project in a box: careful-development, which always waits for a person at `approve`. */
export const PILOT_WORKFLOW = 'workflow: "careful-development",';

export const ticket = (name: "slug-spaces" | "impossible"): Ticket =>
  parseTicket(JSON.parse(readFileSync(join(ROOT, "examples/tickets", `${name}.json`), "utf8")));

/** Names the people whose comments may command the pilot project, and commits that to the factory. */
export function approvers(made: { factory: string }, logins: string[], approval?: string, protectedOk?: string): void {
  const file = join(made.factory, "factory/projects/pilot.ts");
  write(made.factory, {
    "factory/projects/pilot.ts": readFileSync(file, "utf8").replace(PILOT_WORKFLOW, `${PILOT_WORKFLOW}\n  approvers: ${JSON.stringify(logins)},${approval ? `\n  approval: ${JSON.stringify(approval)},` : ""}${protectedOk ? `\n  protectedOk: ${JSON.stringify(protectedOk)},` : ""}`),
  });
  commitAll(made.factory, "chore: name the approvers");
}

/** Adds settings to the pilot project, as lines of its definition, and commits that to the factory. */
export function configure(made: { factory: string }, lines: string): void {
  const file = join(made.factory, "factory/projects/pilot.ts");
  write(made.factory, { "factory/projects/pilot.ts": readFileSync(file, "utf8").replace(PILOT_WORKFLOW, `${PILOT_WORKFLOW}\n  ${lines}`) });
  commitAll(made.factory, "chore: configure the project");
}

export function box(): { base: string; factory: string; data: string; repo: string; forge: string } {
  const base = scratch("ticket");
  const factory = join(base, "factory-repo");
  const data = join(base, "data");
  mkdirSync(data);
  const example = join(factory, ".conveyor/example");
  mkdirSync(example, { recursive: true });
  cpSync(join(ROOT, "factory"), join(factory, "factory"), { recursive: true });
  // The real pilot is paused; the played trackers play it, so it is watched here. Its runs wait for plan approval.
  const pilot = join(factory, "factory/projects/pilot.ts");
  writeFileSync(pilot, readFileSync(pilot, "utf8").replace("  paused: true,\n", "").replace('workflow: "ticket-to-merge-request",', PILOT_WORKFLOW));
  write(factory, { ".gitignore": ".conveyor/\n" });
  git(factory, "init", "--quiet", "--initial-branch=main");
  commitAll(factory, "chore: add the factory");
  return { base, factory, data, ...sample(example) };
}

export const FIXED = `/** A title as it appears in a web address. */
export function slug(title) {
  return title.toLowerCase().trim().replace(/\\s+/g, "-");
}
`;
export const BROKEN = `export const slug = (title) => title;\n`;

export interface Play {
  /** What the implementer and the fixer leave in src/slug.js, call by call. The last one stays. */
  writes?: string[];
  /** The reviewer's findings, call by call. */
  blocking?: string[][];
  /** Other files the implementer and the fixer leave, call by call: a path and its text, or null to remove it. */
  alsoWrites?: { [path: string]: string | null }[];
  needsInput?: string;
  /** What the planner, or the implementer and the fixer call by call, say of work that does not fit the size limit. */
  planTooBig?: Json;
  tooBig?: (Json | undefined)[];
  /** The packages the planner names as missing. */
  planMissing?: string[];
  /** The files the planner lists, instead of src/slug.js alone. */
  planFiles?: string[];
  /** The implementer goes on until it is stopped. */
  hangs?: boolean;
  /** What the reviser leaves in src/slug.js, call by call. The last one stays. */
  revises?: string[];
  /** The acceptance points and pages the planner lists, and the pages the implementer corrects them to. */
  points?: string[];
  pages?: { address: string; name: string; signIn: boolean }[];
  implementPages?: { address: string; name: string; signIn: boolean }[];
  /** The ticket checks the checker writes, and the visual faults it names. Without them it writes none. */
  checks?: { name: string; source: string; point?: number; already?: boolean }[];
  /** The second look's answers to the checks it is asked about. Without it, the page is wrong every time. */
  judge?: (asked: { name: string }[]) => { name: string; verdict: string; reason: string; source?: string }[];
  faults?: string[];
  /** The made-up data the implementer, the reviser and the reviewer list. Without it each lists none. */
  madeUp?: { [agent: string]: { file: string; stands_for: string; capture: string }[] };
  /** What the diagnoser answers about a stop no rule knows. Without it the call fails, and the fallback shows. */
  diagnosis?: Json;
  /** Runs when an agent is called, before it answers. */
  before?: (agent: string) => void | Promise<void>;
}

/** What a revision leaves: underscores count as separators too. */
export const REVISED = FIXED.replace("/\\s+/g", "/[\\s_]+/g");

/**
 * Leaves a file in a workspace whose folder is on this computer, or, in a container's, through a command in it: base64 in
 * chunks, because one argument of a command may not pass 128 KB.
 */
async function put(workspace: Workspace, path: string, text: string | null): Promise<void> {
  const signal = new AbortController().signal;
  if (existsSync(workspace.dir)) {
    const file = join(workspace.dir, path);
    if (text === null) rmSync(file, { force: true });
    else {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, text);
    }
    return;
  }
  const quoted = JSON.stringify(path);
  if (text === null) return void (await workspace.run(`rm -f ${quoted}`, signal));
  await workspace.run(`mkdir -p "$(dirname ${quoted})" && : > ${quoted}`, signal);
  const encoded = Buffer.from(text).toString("base64");
  for (let at = 0; at < encoded.length; at += 60_000) {
    const done = await workspace.run(`printf %s ${encoded.slice(at, at + 60_000)} | base64 -d >> ${quoted}`, signal);
    if (done.exitCode !== 0) throw new Error(`could not write ${path}: ${done.output}`);
  }
}

/** The model, played in the run's own directory: a plan, a change to src/slug.js and a review. */
export function playedModel(play: Play) {
  const calls: { agent: string; input: { [k: string]: any }; pictures?: Parameters<AgentBackend["run"]>[0]["pictures"] }[] = [];
  const diagnoses: { [k: string]: any }[] = [];
  let writes = 0;
  let reviews = 0;
  let revisions = 0;
  const usage = { inputTokens: 100, outputTokens: 10, costUsd: 0.01, turns: 1 };
  const backend: AgentBackend = {
    async run({ agent, input, workspace, signal, pictures }) {
      if (agent.name === "diagnoser") {
        diagnoses.push(input);
        if (play.diagnosis === undefined) throw new Error("the stand-in model gives no diagnosis");
        return { usage, output: play.diagnosis };
      }
      calls.push({ agent: agent.name, input, ...(pictures && { pictures }) });
      await play.before?.(agent.name);
      if (agent.name === "reviser") {
        const list = play.revises ?? [REVISED];
        await put(workspace, "src/slug.js", list[Math.min(revisions++, list.length - 1)]!);
        return { usage, output: { summary: "Handled the review.\nMore words.", tests_added: [], notes: [], made_up: (play.madeUp?.reviser ?? []) as Json } };
      }
      if (agent.name === "planner") {
        const plan: { [k: string]: Json } = {
          summary: "Trim the title and join words with one dash.", steps: ["Change slug()", "Add a test"], files: play.planFiles ?? ["src/slug.js"],
          risks: [], needs_input: play.needsInput !== undefined,
        };
        if (play.needsInput) plan.question = play.needsInput;
        if (play.planTooBig) plan.too_big = play.planTooBig;
        if (play.planMissing) plan.missing_packages = play.planMissing;
        if (play.points) plan.points = play.points;
        if (play.pages) plan.pages = play.pages;
        return { usage, output: plan };
      }
      // A plan made again from a person's words: it says which, so that a test sees they arrived.
      if (agent.name === "replanner" || agent.name === "refiner") {
        const inputs = input.inputs as any;
        const said = agent.name === "replanner" ? inputs.approve.comment : inputs.clarify.comment;
        return {
          usage,
          output: { summary: `Plan again, given: ${said}`, steps: ["Change slug()", "Add a test"], files: ["src/slug.js"], risks: [], needs_input: false },
        };
      }
      if (agent.name === "checker") return { usage, output: { checks: (play.checks ?? []) as Json, faults: play.faults ?? [], notes: [] } };
      if (agent.name === "judge") {
        const asked = (input.inputs as any).checks as { name: string }[];
        const answers = play.judge?.(asked) ?? asked.map((c) => ({ name: c.name, verdict: "page-wrong", reason: "The page does not show it." }));
        return { usage, output: { checks: answers as unknown as Json } };
      }
      if (agent.name === "reviewer") {
        return { usage, output: { blocking: play.blocking?.[reviews++] ?? [], notes: ["Reads well."], made_up: (play.madeUp?.reviewer ?? []) as Json } };
      }
      if (play.hangs) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      const list = play.writes ?? [FIXED];
      const call = writes;
      await put(workspace, "src/slug.js", list[Math.min(writes++, list.length - 1)]!);
      for (const [path, text] of Object.entries(play.alsoWrites?.[call] ?? {})) await put(workspace, path, text);
      return {
        usage,
        output: { summary: "Slugs no longer keep extra spaces.", tests_added: [], notes: [], made_up: (play.madeUp?.[agent.name] ?? []) as Json, ...(play.tooBig?.[call] ? { too_big: play.tooBig[call]! } : {}), ...(play.implementPages ? { pages: play.implementPages } : {}) },
      };
    },
  };
  return { backend, calls, diagnoses };
}
