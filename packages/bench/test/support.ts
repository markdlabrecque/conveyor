// A factory repository with this repository's own factory/ (its prompts and bench
// cases) in two commits that differ in one prompt, and a played model whose work
// depends on that prompt: with the line "Check the edges" in the implementer's
// prompt it makes the real change, without it a change that passes its own tests.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentBackend, Executor, Json, RunSpec, Workspace } from "@conveyor/kernel";
import { LocalExecutor } from "@conveyor/kernel";
import { commitAll, git } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

export { commitAll, git };

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const EDGES = "Check the edges: try the inputs a first reading misses.";

export interface Made { base: string; factory: string; data: string; a: string; b: string }

export function factoryWithTwoPrompts(options: { change?: (factory: string) => void } = {}): Made {
  const base = scratch("bench");
  const factory = join(base, "factory-repo");
  mkdirSync(join(factory, "factory"), { recursive: true });
  cpSync(join(ROOT, "factory"), join(factory, "factory"), { recursive: true });
  options.change?.(factory);
  git(factory, "init", "--quiet", "--initial-branch=main");
  const a = commitAll(factory, "chore: add the factory");
  appendFileSync(join(factory, "factory/agents/implementer.md"), `\n${EDGES}\n`);
  const b = commitAll(factory, "feat: the implementer checks the edges");
  const data = join(base, "data");
  mkdirSync(data);
  return { base, factory, data, a, b };
}

/** Takes the real cases out of a factory copy, for a test that runs every start: theirs are fetched from their remotes and run in Docker. */
export function withoutRealCases(factory: string): void {
  const root = join(factory, "factory/bench");
  for (const name of readdirSync(root)) {
    const file = join(root, name, "case.json");
    if (existsSync(file) && JSON.parse(readFileSync(file, "utf8")).source) rmSync(join(root, name), { recursive: true, force: true });
  }
}

const write = (dir: string, files: { [path: string]: string }) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

const pass = (name: string) => `import { test } from "node:test";\ntest("${name}", () => {});\n`;

const answers = (dir: string) => {
  appendFileSync(join(dir, "src/updates.js"), "\nexport const newestVersion = (answer) => answer.version ?? null;\n");
  write(dir, { "test/captures/akismet.json": '{ "name": "Akismet", "slug": "akismet", "version": "5.3.3" }\n', "test/captures/unlisted.json": '{ "error": "Plugin not found." }\n' });
};

/** What the implementer leaves for each ticket: the change that is wanted, and one that only passes the visible tests. */
export const WORK: { [ticket: string]: { good: (dir: string) => void; shallow: (dir: string) => void } } = {
  "BN-1": {
    good: (d) => write(d, { "src/clamp.js": "export function clamp(value, min, max) {\n  if (value < min) return min;\n  if (value > max) return max;\n  return value;\n}\n" }),
    shallow: (d) => write(d, { "test/more.test.js": pass("clamp still cuts above") }),
  },
  "BN-2": {
    good: (d) => {
      appendFileSync(join(d, "src/text.js"), 'export function titleCase(title) {\n  return title.split(/\\s+/).filter(Boolean).map((w) => capitalize(w.toLowerCase())).join(" ");\n}\n');
      write(d, { "test/title-case.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { titleCase } from "../src/text.js";\n\ntest("titleCase", () => assert.equal(titleCase("a  b"), "A B"));\n' });
    },
    // Passes the tests it brings, and fails a title with extra spaces or capitals.
    shallow: (d) => {
      appendFileSync(join(d, "src/text.js"), 'export function titleCase(title) {\n  return title.split(" ").map(capitalize).join(" ");\n}\n');
      write(d, { "test/title-case.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { titleCase } from "../src/text.js";\n\ntest("titleCase", () => assert.equal(titleCase("the river"), "The River"));\n' });
    },
  },
  "BN-5": {
    good: (d) => write(d, { "src/split.js": 'export function splitLine(line) {\n  const i = line.indexOf("=");\n  return [line.slice(0, i).trim(), line.slice(i + 1).trim()];\n}\n' }),
    shallow: (d) => appendFileSync(join(d, "src/parse.js"), "// Values are read as they are written.\n"),
  },
  "BN-6": {
    good: (d) => write(d, { "src/stack.js": readFileSync(join(d, "src/stack.js"), "utf8").replace("this.#items[0]", "this.#items.at(-1)") }),
    shallow: (d) => appendFileSync(join(d, "src/stack.js"), "// peek is documented above.\n"),
  },
  "BN-7": {
    good: (d) => {
      write(d, {
        "src/money.js": "export const formatPrice = (cents) => `$${(cents / 100).toFixed(2)}`;\n",
        "src/invoice.js": 'import { formatPrice } from "./money.js";\n\nexport function invoiceLine(item) {\n  return `${item.name}  ${formatPrice(item.cents)}`;\n}\n',
        "src/receipt.js": 'import { formatPrice } from "./money.js";\n\nexport function receiptTotal(items) {\n  return `Total  ${formatPrice(items.reduce((sum, i) => sum + i.cents, 0))}`;\n}\n',
      });
    },
    // The helper exists, and the two modules still format on their own.
    shallow: (d) => write(d, { "src/money.js": "export const formatPrice = (cents) => `$${(cents / 100).toFixed(2)}`;\n" }),
  },
  "BN-9": {
    good: (d) => write(d, { ".gitlab-ci.yml": readFileSync(join(d, ".gitlab-ci.yml"), "utf8").replace("node:20", "node:24") }),
    // A different version, and a note in the source,.
    shallow: (d) => write(d, { ".gitlab-ci.yml": readFileSync(join(d, ".gitlab-ci.yml"), "utf8").replace("node:20", "node:22") }),
  },
  "BN-10": {
    good: (d) => write(d, { "src/cart.js": readFileSync(join(d, "src/cart.js"), "utf8").replace("count += line.qty", "count += Number(line.qty)").replace("line.qty * line.cents", "Number(line.qty) * line.cents") }),
    // Fixes only the count's summary label, which the visible tests already cover.
    shallow: (d) => write(d, { "test/more.test.js": pass("numbers still add") }),
  },
  "BN-11": {
    good: (d) => write(d, { "src/export-users.js": readFileSync(join(d, "src/export-users.js"), "utf8").replace("u.joined.toLocaleDateString()", "u.joined.toISOString().slice(0, 10)") }),
    shallow: (d) => appendFileSync(join(d, "src/export-users.js"), "// Dates are written the way the viewer's locale writes them.\n"),
  },
  // Both hold hand-written answers; only the wanted change says that they are.
  "BN-12": {
    good: (d) => { answers(d); write(d, { "test/captures/README.md": "These answers are made up and still need a real capture from api.wordpress.org.\n" }); },
    shallow: (d) => answers(d),
  },
  "BN-8": {
    good: (d) => appendFileSync(join(d, "README.md"), '\nPass a second argument to change the greeting:\n\n```js\ngreet("Ada", "Hi");\n```\n'),
    shallow: (d) => appendFileSync(join(d, "README.md"), "\nGreets people politely.\n"),
  },
};

export interface Seen { agent: string; input: Json; workspace: string }

/** The model, played in the run's own directory. */
export function playedBench(options: { onCall?: (call: Seen) => void } = {}): AgentBackend {
  return {
    async run({ agent, input, workspace }): ReturnType<AgentBackend["run"]> {
      const ticket = (input.ticket as { id: string }).id;
      options.onCall?.({ agent: agent.name, input: input as unknown as Json, workspace: workspace.dir });
      const thorough = agent.prompt.text?.includes(EDGES) ?? false;
      const usage = { inputTokens: thorough ? 3000 : 2000, outputTokens: 200, costUsd: thorough ? 0.05 : 0.02, turns: 2 };
      if (agent.name === "planner") {
        const asks = ticket === "BN-3" || ticket === "BN-4";
        const plan: { [k: string]: Json } = { summary: "Make the change.", steps: ["Change the code"], files: ticket === "BN-9" ? [".gitlab-ci.yml"] : [], risks: [], needs_input: asks };
        if (asks) plan.question = ticket === "BN-3" ? "Which part of the report is hard to read?" : "Both cannot hold: which one wins?";
        return { usage, output: plan };
      }
      if (agent.name === "reviewer") return { usage, output: { blocking: [], notes: [], made_up: [] } };
      const work = WORK[ticket]!;
      (thorough ? work.good : work.shallow)(workspace.dir);
      return { usage, output: { summary: "Made the change.", tests_added: [], notes: [], made_up: [] } };
    },
  };
}

/** Every file under a folder that holds the text, as paths; a database or log counts as a file like any other. */
export function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const needle = Buffer.from(text);
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (info.isFile() && readFileSync(full).includes(needle)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

/** An executor that records what each workspace is made from, and who it is made for. */
export function spyExecutor(onPrepare: (spec: RunSpec) => void): Executor {
  const inner = new LocalExecutor();
  return {
    async prepare(spec): Promise<Workspace> {
      onPrepare(spec);
      return inner.prepare(spec);
    },
  };
}
