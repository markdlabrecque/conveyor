// Intent: the first part of renaming Foundry to Conveyor - "Foundry's code accepts the name Conveyor beside
// Foundry everywhere a name is stored or read outside the code, while it still writes the old name": both package
// names, both mirror paths, an older id for a project and an environment so that stored runs still find theirs
// (ticket ids too, so FND-37 and CNV-37 are one ticket), a lock that also covers the data folder, temporary folders,
// and a run's workspace marked under either name.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { acquire, LocalExecutor, lockPath, processStart, projectTicketNumber, repoPath, sweepTemp } from "@foundry/kernel";
import { commitAll, git, runsIn, sandbox, write, clean, type Sandbox } from "./support.ts";
import { scratch } from "./scratch.ts";

const CLI = fileURLToPath(new URL("../../cli/src/foundry.ts", import.meta.url));

/** Rewrites one file of the sandbox's factory and commits it. */
function redefine(box: Sandbox, path: string, change: (text: string) => string): void {
  const file = join(box.factory, path);
  writeFileSync(file, change(readFileSync(file, "utf8")));
  commitAll(box.factory, "chore: rename");
}

test("definitions that import @conveyor/kernel load and validate", () => {
  const box = sandbox();
  redefine(box, "factory/projects/greeter.ts", (text) => text.replace("@foundry/kernel", "@conveyor/kernel"));
  const checked = box.cli(["validate"]);
  assert.equal(checked.code, 0, checked.err);
  assert.match(checked.out, /2 projects/);
});

test("a renamed project and environment are found by the ids they had, and so is a run stored under one", () => {
  const box = sandbox();
  redefine(box, "factory/environments/node.ts", (text) => text.replace('"node-24"', '"foundry"'));
  redefine(box, "factory/projects/handbook.ts", (text) => text.replace('"node-24"', '"foundry"'));
  redefine(box, "factory/projects/greeter.ts", (text) => text
    .replace('project("greeter"', 'project("foundry"').replace('"node-24"', '"foundry"')
    .replace('documentation: "docs-change"', '"foundry:docs": "fix-and-test"'));
  const before = box.cli(["run", "--project", "foundry", "--ticket", box.ticket("T-1", { labels: ["conveyor:docs"] })]);
  assert.equal(before.code, 0, before.err);
  const [stored] = runsIn(before.out);

  // The environment first, while the projects still name the old id; then the project itself.
  redefine(box, "factory/environments/node.ts", (text) => text.replace('"foundry"', '"conveyor"'));
  redefine(box, "factory/projects/greeter.ts", (text) => text.replace('project("foundry"', 'project("conveyor"'));
  const valid = box.cli(["validate"]);
  assert.equal(valid.code, 0, valid.err);

  const after = box.cli(["run", "--project", "foundry", "--ticket", box.ticket("T-2")]);
  assert.equal(after.code, 0, after.err);
  const counted = box.cli(["stats", "--project", "conveyor", "--by", "workflow", "--json"]);
  assert.equal(counted.code, 0, counted.err);
  assert.equal((JSON.parse(counted.out) as { runs: { measures: { runs: number } }[] }).runs.reduce((sum, row) => sum + row.measures.runs, 0), 2);
  const replayed = box.cli(["replay", stored!.id, "--definitions", git(box.factory, "rev-parse", "HEAD")]);
  assert.equal(replayed.code, 0, replayed.out + replayed.err);
});

test("a factory holding both of the product's names as two projects, environments or workflow folders is refused", () => {
  const box = sandbox();
  redefine(box, "factory/projects/greeter.ts", (text) => text.replace('project("greeter"', 'project("foundry"'));
  redefine(box, "factory/projects/handbook.ts", (text) => text.replace('project("handbook"', 'project("conveyor"'));
  const environment = readFileSync(join(box.factory, "factory/environments/node.ts"), "utf8");
  const own = 'import { extend } from "@foundry/kernel";\nimport base from "../fix-and-test.ts";\nexport default extend("NAME-careful", base, {});\n';
  write(box.factory, {
    "factory/environments/first.ts": environment.replace('"node-24"', '"foundry"'),
    "factory/environments/second.ts": environment.replace('"node-24"', '"conveyor"'),
    "factory/workflows/foundry/careful.ts": own.replace("NAME", "foundry"),
    "factory/workflows/conveyor/careful.ts": own.replace("NAME", "conveyor"),
  });
  commitAll(box.factory, "chore: hold both names");
  const checked = box.cli(["validate"]);
  assert.notEqual(checked.code, 0);
  for (const what of ["project", "environment", "workflow folder"]) {
    assert.ok((checked.out + checked.err).includes(`${what} "foundry" and ${what} "conveyor" are one ${what}`), checked.out + checked.err);
  }
});

test("a workflow folder named by the id the project had is that project's", () => {
  const box = sandbox();
  redefine(box, "factory/projects/greeter.ts", (text) => text.replace('project("greeter"', 'project("conveyor"'));
  write(box.factory, { "factory/workflows/foundry/careful.ts": 'import { extend } from "@foundry/kernel";\nimport base from "../fix-and-test.ts";\nexport default extend("careful", base, {});\n' });
  commitAll(box.factory, "feat: its own workflow");
  const checked = box.cli(["validate"]);
  assert.equal(checked.code, 0, checked.out + checked.err);
});

test("a ticket id with the prefix of the project's other name is that project's ticket", () => {
  assert.equal(projectTicketNumber("FND-37", { id: "conveyor" } as never), 37);
  assert.equal(projectTicketNumber("CNV-37", { id: "foundry" } as never), 37);
  assert.equal(projectTicketNumber("CNV-37", { id: "greeter" } as never), null);
});

test("a repository under either name's mirrors folder is the copy in the data folder", () => {
  for (const repo of ["./.foundry/mirrors/greeter.git", "./.conveyor/mirrors/greeter.git", ".conveyor/mirrors/greeter.git"]) {
    assert.equal(repoPath("/srv/factory", "/srv/data", repo), "/srv/data/mirrors/greeter.git", repo);
  }
});

/** A process that serves a factory, its lock files kept in the test's own folder. */
function serve(t: TestContext, box: Sandbox, factory: string) {
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--stop-seconds", "2", "--factory", factory, "--data", box.data],
    { env: { ...clean(), XDG_RUNTIME_DIR: join(box.base, "run") } });
  let out = "";
  let err = "";
  child.stderr.on("data", (d: Buffer) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const started = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      out += d;
      if (out.includes("mcp:")) resolve();
    });
    void exited.then(() => reject(new Error(`serve ended: ${err}`)));
  });
  started.catch(() => {});
  t.after(() => void child.kill("SIGKILL"));
  return { child, started, exited, err: () => err };
}

test("a second install's factory cannot serve the data folder the first one serves", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const other = join(box.base, "conveyor-install");
  git(box.base, "clone", "--quiet", box.factory, other);
  const first = serve(t, box, box.factory);
  await first.started;
  const second = serve(t, box, other);
  assert.equal(await Promise.race([second.exited, second.started.then(() => "serving too", () => second.exited)]), 1);
  assert.match(second.err(), new RegExp(`already serving this data folder: pid ${first.child.pid},`));
  first.child.kill("SIGTERM");
  await first.exited;
  await serve(t, box, other).started;
});

test("a factory locked under the other name's lock file is held", () => {
  const base = scratch("lock");
  const factory = join(base, "factory");
  mkdirSync(factory);
  const path = lockPath(factory, join(base, "run"));
  write(join(base, "run"), { [join("conveyor", path.split("/").at(-1)!)]: JSON.stringify({ pid: process.pid, start: null, since: 0, factory, data: "elsewhere" }) });
  assert.throws(() => acquire(path, factory, join(base, "data")), /already serving this factory/);
  assert.equal(existsSync(join(base, "data", "serve.lock")), false);
});

test("a killed process's temporary folder goes under either name", () => {
  const base = scratch("sweep");
  const gone = spawnSync("true").pid;
  for (const name of [`foundry-tmp-${gone}-none-aaaaaa`, `conveyor-tmp-${gone}-none-bbbbbb`, `conveyor-tmp-${process.pid}-none-cccccc`, "conveyor-tmp-notes"]) mkdirSync(join(base, name));
  sweepTemp(base);
  assert.deepEqual(readdirSync(base).sort(), [`conveyor-tmp-${process.pid}-none-cccccc`, "conveyor-tmp-notes"]);
});

test("a workspace a version under the other name marked as ready is not cloned again", async () => {
  const base = scratch("workspace");
  const dir = join(base, "workspace");
  mkdirSync(dir);
  git(dir, "init", "--quiet");
  write(dir, { ".git/conveyor-ready": "", "half-done.txt": "work in progress\n" });
  await new LocalExecutor().prepare({ dir: base } as never);
  assert.equal(readFileSync(join(dir, "half-done.txt"), "utf8"), "work in progress\n");
});

test("a command left running that a version under the other name recorded is stopped", async (t) => {
  const base = scratch("leftover");
  const dir = join(base, "workspace");
  mkdirSync(dir);
  git(dir, "init", "--quiet");
  write(dir, { "notes.md": "work\n" });
  commitAll(dir, "chore: work");
  const left = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
  const exited = new Promise((resolve) => left.once("exit", (_, signal) => resolve(signal)));
  t.after(() => void left.kill("SIGKILL"));
  const record = join(dir, ".git", "conveyor-command");
  write(dir, { ".git/conveyor-ready": "", ".git/conveyor-command": `${left.pid} ${processStart(left.pid!)}` });
  const workspace = await new LocalExecutor().prepare({ dir: base } as never);
  await workspace.reset("HEAD");
  assert.equal(existsSync(record), false);
  assert.equal(await exited, "SIGKILL");
});
