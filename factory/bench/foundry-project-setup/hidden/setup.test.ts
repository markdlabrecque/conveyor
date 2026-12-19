// Hidden check, written from the ticket FND-12: "When setting up a project with Foundry, it should copy in the default
// workflows." The project then owns its copies and can edit them; the copies are YAML; nothing that exists is overwritten;
// the step reports what it copied. The ticket does not name the command, so the check reads it from the command line's own
// usage text (the line that sets a project up) and fills in the arguments that line asks for. What it then looks at is a
// scratch factory: what loads from it, which workflows the project has, and whether a second run leaves edits alone.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { loadDefinitions, parseTicket, selectWorkflow, validate, workflowsOf } from "@foundry/kernel";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "packages/cli/src/foundry.ts");
const SETS_UP = /\b(setup|set-up|init|initiali[sz]e|add|create|register|new)\b/;

const run = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
  const env = { ...process.env, FOUNDRY_HOME: "", NODE_TEST_CONTEXT: "" };
  execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }));
});

function scratch(t: { after: (fn: () => void) => void }): string {
  const tmp = mkdtempSync(join(tmpdir(), "hidden-setup-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", tmp]);
  cpSync(join(ROOT, "factory"), join(tmp, "factory"), { recursive: true });
  return tmp;
}

/** The usage lines that set a project up, each as the words that run it with every required argument filled in. */
async function setUpCommands(): Promise<string[][]> {
  const usage = (await run([])).out;
  const commands: string[][] = [];
  for (const line of usage.split("\n")) {
    const tokens = line.trim().split(/\s+/);
    const first = tokens.findIndex((w) => w.startsWith("<") || w.startsWith("[") || w.startsWith("--"));
    const words = tokens.slice(0, first < 0 ? tokens.length : first);
    if (!/^\s{1,4}\S/.test(line) || !words.length || words.length > 3 || !words.some((w) => SETS_UP.test(w))) continue;
    if (!words.includes("project") && !/<(project|id|name)/.test(line)) continue;
    const argv = [...words];
    let optional = 0;
    for (let i = first; i >= 0 && i < tokens.length; i++) {
      const token = tokens[i]!;
      const wasOptional = optional > 0 || token.startsWith("[");
      optional += (token.match(/\[/g) ?? []).length - (token.match(/\]/g) ?? []).length;
      const bare = token.replace(/[[\]]/g, "");
      const valueOf = (name: string) => /repo|path|dir|folder|url/.test(name) ? "../shop" : /id|name|project|slug/.test(name) ? "shop" : "main";
      if (bare.startsWith("--")) {
        const next = tokens[i + 1]?.replace(/[[\]]/g, "");
        const takes = next?.startsWith("<") ? next : null;
        // A repository is what a project is set up for, so it is passed even where the usage calls it optional.
        if (wasOptional && !/repo|path/.test(bare)) { if (takes) { optional += (tokens[i + 1]!.match(/\[/g) ?? []).length - (tokens[i + 1]!.match(/\]/g) ?? []).length; i++; } continue; }
        argv.push(bare);
        if (takes) { argv.push(valueOf(`${bare}${takes}`)); optional += (tokens[i + 1]!.match(/\[/g) ?? []).length - (tokens[i + 1]!.match(/\]/g) ?? []).length; i++; }
      } else if (bare.startsWith("<") && !wasOptional) argv.push(valueOf(bare));
    }
    commands.push(argv);
  }
  return commands;
}

/** Sets "shop" up in a scratch factory by the first usage line that makes workflows appear there. */
async function setUp(tmp: string): Promise<{ argv: string[]; out: string; code: number; folder: string }> {
  const where = ["--factory", tmp, "--data", join(tmp, "data")];
  const before = (): string => JSON.stringify(readdirSync(join(tmp, "factory"), { recursive: true }).sort());
  const tried: string[] = [];
  for (const argv of await setUpCommands()) {
    const was = before();
    const done = await run([...argv, ...where]);
    tried.push(`${argv.join(" ")} -> ${done.code}`);
    if (done.code === 0 && before() !== was) return { argv, ...done, folder: tmp };
  }
  assert.fail(`no setup step in the usage text changed the factory; tried: ${tried.join("; ") || "nothing that sets a project up"}`);
}

const owned = (tmp: string) => {
  const folder = join(tmp, "factory/workflows/shop");
  assert.ok(existsSync(folder), "the project's workflows are in a folder of its own, factory/workflows/shop/");
  return readdirSync(folder).filter((n) => /\.ya?ml$/.test(n)).map((n) => join(folder, n));
};

test("setting a project up gives it its own YAML copies of the careful and the quick default, and it loads", async (t) => {
  const tmp = scratch(t);
  const done = await setUp(tmp);
  assert.ok(owned(tmp).length >= 2, "at least the careful and the quick default are copied as YAML");

  const defs = (await loadDefinitions(tmp, { dirty: true })).definitions;
  assert.deepEqual(defs.loadErrors, []);
  assert.deepEqual(validate(defs), []);
  const mine = Object.values(defs.projectWorkflows!.shop ?? {});
  for (const id of ["ticket-to-merge-request", "quick-merge-request"]) {
    assert.ok(mine.some((w) => isDeepStrictEqual(w.steps, defs.workflows[id]!.steps)), `the project has its own copy of ${id}`);
  }

  const shop = defs.projects.shop;
  assert.ok(shop, "the project file is written and loads");
  if (done.argv.includes("../shop")) assert.equal(shop.repo, "../shop");
  const ids = new Set(Object.keys(defs.projectWorkflows!.shop!));
  assert.ok(workflowsOf(shop).some((id) => ids.has(id)), "the project offers its own workflows");
  assert.ok(ids.has(selectWorkflow(shop, parseTicket({ id: "T-1", title: "x" }))), "a ticket runs on the project's own copy, not the shared one");
  assert.ok(owned(tmp).some((file) => done.out.includes(file.split("/").pop()!)), `it reports what it copied: ${done.out}`);
});

test("the copies are the project's own: setting up again overwrites nothing", async (t) => {
  const tmp = scratch(t);
  const done = await setUp(tmp);
  const files = [...owned(tmp), join(tmp, "factory/projects/shop.ts")];
  for (const file of files) writeFileSync(file, `${readFileSync(file, "utf8")}\n# edited by the project\n`);
  const edited = files.map((file) => readFileSync(file, "utf8"));
  await run([...done.argv, "--factory", tmp, "--data", join(tmp, "data")]);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), edited);
});
