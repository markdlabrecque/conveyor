// Intent: "loadDefinitions reads all factory/ files of a commit through one `git cat-file --batch` process instead of one
// git process per file. The definitions, their hash, the refusals (links, submodules, paths outside factory/) and the
// errors for a missing or unreadable object stay as they are". The link refusal is owned by yaml-workflows.test.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadDefinitions } from "@conveyor/kernel";
import { scratch } from "./scratch.ts";
import { commitAll, git, write } from "./support.ts";

// The mark, the accents and the CRLF must reach the definitions as committed.
const PROMPT = "\uFEFFRéviser the café menu — 漢字 🚀\r\nKeep the prices.\r\n";

function repo(files: { [path: string]: string }): string {
  const dir = scratch("load");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, files);
  commitAll(dir, "chore: start");
  return dir;
}

const agentFiles = (names: string[]) => Object.fromEntries(names.flatMap((name) => [
  [`factory/agents/${name}.ts`, `export default { type: "agent", name: "${name}", prompt: { file: "${name}.md" } };\n`],
  [`factory/agents/${name}.md`, `${name}: ${PROMPT}`],
]));

test("a commit's factory/ is read by one git process, and every file arrives whole under its own name", async (t) => {
  const names = ["implementer", "planner", "reviewer"];
  const root = repo(agentFiles(names));
  const trace = join(scratch("trace"), "git.log");
  const before = process.env.GIT_TRACE;
  t.after(() => before === undefined ? delete process.env.GIT_TRACE : process.env.GIT_TRACE = before);
  process.env.GIT_TRACE = trace;

  const { definitions } = await loadDefinitions(root);

  const commands = readFileSync(trace, "utf8").match(/(?<=trace: built-in: git cat-file ).*/g);
  assert.deepEqual(commands, ["--batch"]);
  assert.deepEqual(definitions.loadErrors, []);
  assert.deepEqual(Object.fromEntries(Object.values(definitions.agents).map((a) => [a.name, a.prompt?.text])), {
    implementer: `implementer: ${PROMPT}`, planner: `planner: ${PROMPT}`, reviewer: `reviewer: ${PROMPT}`,
  });
});

test("a submodule in factory/ is refused", async () => {
  const root = repo(agentFiles(["implementer"]));
  git(root, "update-index", "--add", "--cacheinfo", `160000,${git(root, "rev-parse", "HEAD")},factory/vendored`);
  git(root, "commit", "--quiet", "--message", "chore: add a submodule");

  await assert.rejects(loadDefinitions(root), { message: "factory/vendored: links and submodules are not allowed in factory/" });
});

test("a committed path that climbs out of factory/ is refused", async () => {
  const root = repo({ x: "x\n" });
  // git's own commands never write a ".." entry, so the trees are written by hand.
  const tree = (mode: string, name: string, id: string) => execFileSync("git", ["hash-object", "-t", "tree", "-w", "--stdin", "--literally"], {
    cwd: root, input: Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]), encoding: "utf8",
  }).trim();
  const climbing = tree("40000", "factory", tree("40000", "..", tree("40000", "..", tree("100644", "x", git(root, "rev-parse", "HEAD:x")))));
  const commit = git(root, "commit-tree", climbing, "-m", "chore: climb out");

  await assert.rejects(loadDefinitions(root, { commit }), { message: "factory/../../x: outside factory/" });
});

/** A committed factory/ whose planner.md object is then damaged, with other files read before and after it. */
function damaged(damage: (object: string) => void): { root: string; id: string } {
  const root = repo(agentFiles(["implementer", "planner", "reviewer"]));
  const id = git(root, "rev-parse", "HEAD:factory/agents/planner.md");
  const object = join(root, ".git", "objects", id.slice(0, 2), id.slice(2));
  chmodSync(object, 0o644);
  damage(object);
  return { root, id };
}

test("a missing object is reported by its id", async () => {
  const { root, id } = damaged((object) => rmSync(object));

  await assert.rejects(loadDefinitions(root), { message: `git cat-file blob ${id}: fatal: git cat-file ${id}: bad file` });
});

test("an unreadable object is reported by its id, with what git says about it", async () => {
  const { root, id } = damaged((object) => writeFileSync(object, "not a git object"));

  await assert.rejects(loadDefinitions(root), (error: Error) => {
    assert.ok(error.message.startsWith(`git cat-file blob ${id}: error: `), error.message);
    assert.match(error.message, new RegExp(`fatal: loose object ${id} .*is corrupt$`));
    return true;
  });
});

// Intent: CNV-162 - a plain folder, not a git repository, is read with a content id that only its readable files change.
const FIXTURE = fileURLToPath(new URL("fixtures/factory", import.meta.url));

test("a plain folder gets a stable id that only the files the loader reads change", async () => {
  const plain = scratch("plain");
  cpSync(FIXTURE, plain, { recursive: true });
  const first = await loadDefinitions(plain);
  const again = await loadDefinitions(plain, { dirty: true });
  assert.match(first.commit!, /^folder-[0-9a-f]{64}$/);
  assert.equal(again.commit, first.commit);
  assert.deepEqual(first.definitions.loadErrors, []);
  const fromGit = repo({ "README.md": "x\n" });
  cpSync(FIXTURE, join(fromGit, "factory"), { recursive: true });
  commitAll(fromGit, "chore: add the factory");
  assert.deepEqual(first.definitions, (await loadDefinitions(fromGit)).definitions);

  write(plain, { ".notes": "x", "node_modules/x.js": "x", "bench/a.txt": "x", ".conveyor/x": "x" });
  assert.equal((await loadDefinitions(plain)).commit, first.commit);

  const flow = join(plain, "workflows/fix-and-test.ts");
  writeFileSync(flow, readFileSync(flow, "utf8").replace('timeout: "1m"', 'timeout: "2m"'));
  const edited = await loadDefinitions(plain);
  assert.notEqual(edited.commit, first.commit);
  assert.deepEqual(edited.definitions.loadErrors, []);
});

test("a link in a plain folder is refused, and a folder with factory/ is still read from git", async () => {
  const plain = scratch("plain");
  cpSync(FIXTURE, plain, { recursive: true });
  symlinkSync(join(plain, "agents/planner.md"), join(plain, "agents/linked.md"));
  await assert.rejects(loadDefinitions(plain), { message: "agents/linked.md: links and submodules are not allowed in factory/" });

  const root = repo(agentFiles(["implementer"]));
  write(root, { "projects/stray.ts": "export default {};\n" });
  const loaded = await loadDefinitions(root);
  assert.equal(loaded.commit, git(root, "rev-parse", "HEAD"));
  assert.equal(loaded.files, undefined);
});
