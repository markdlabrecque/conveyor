// Intent: "When setting up a project with Conveyor, it should copy in the default workflows." Setup copies the careful
// and quick defaults into the project's own folder as YAML; the project owns them, and setup never overwrites them.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions, parseTicket, selectWorkflow, validate } from "@conveyor/kernel";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI = join(ROOT, "packages/cli/src/conveyor.ts");

function scratch(t: { after: (fn: () => void) => void }): string {
  const tmp = mkdtempSync(join(tmpdir(), "project-setup-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", tmp]);
  cpSync(join(ROOT, "factory"), join(tmp, "factory"), { recursive: true });
  return tmp;
}

const setup = (tmp: string, id = "shop") => new Promise<{ code: number; out: string }>((resolve) => {
  const env = { ...process.env, CONVEYOR_HOME: "", NODE_TEST_CONTEXT: "" };
  execFile(process.execPath, [CLI, "project", "setup", id, "--repo", "../shop", "--factory", tmp, "--data", join(tmp, "data")], { env },
    (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }));
});

test("project setup copies the default workflows in as YAML the project owns", async (t) => {
  const tmp = scratch(t);
  const first = await setup(tmp);
  assert.equal(first.code, 0, first.out);
  const own = join(tmp, "factory/workflows/shop");
  assert.deepEqual(readdirSync(own).sort(), ["careful-development.yaml", "quick-merge-request.yaml", "ticket-to-merge-request.yaml"]);
  assert.ok(existsSync(join(tmp, "factory/projects/shop.ts")));
  assert.match(first.out, /copied factory\/workflows\/shop\/ticket-to-merge-request\.yaml/);
  assert.match(first.out, /copied factory\/workflows\/shop\/careful-development\.yaml/);
  assert.match(first.out, /copied factory\/workflows\/shop\/quick-merge-request\.yaml/);
  assert.match(first.out, /copied factory\/projects\/shop\.ts/);
  for (const variant of ["ticket-to-merge-request-browser", "revise-merge-request", "revise-merge-request-browser"]) {
    assert.match(first.out, new RegExp(`not copied ${variant}: `));
  }

  const defs = (await loadDefinitions(tmp, { dirty: true })).definitions;
  assert.deepEqual(defs.loadErrors, []);
  assert.deepEqual(validate(defs), []);
  const flows = defs.projectWorkflows!.shop!;
  assert.deepEqual(Object.keys(flows).sort(), ["shop-careful-development", "shop-quick-merge-request", "shop-ticket-to-merge-request"]);
  for (const id of ["ticket-to-merge-request", "careful-development", "quick-merge-request"]) {
    assert.deepEqual(flows[`shop-${id}`]!.steps, defs.workflows[id]!.steps);
    assert.deepEqual(flows[`shop-${id}`]!.flow, defs.workflows[id]!.flow);
  }
  const shop = defs.projects.shop!;
  assert.equal(shop.repo, "../shop");
  assert.equal(selectWorkflow(shop, parseTicket({ id: "T-1", title: "x" })), "shop-ticket-to-merge-request");
  assert.equal(selectWorkflow(shop, parseTicket({ id: "T-2", title: "x", labels: ["conveyor:quick"] })), "shop-quick-merge-request");
  assert.equal(selectWorkflow(shop, parseTicket({ id: "T-3", title: "x", labels: ["conveyor:careful"] })), "shop-careful-development");

  // The project owns its copies: an edit survives setup run again.
  const quick = join(own, "quick-merge-request.yaml");
  const projectFile = join(tmp, "factory/projects/shop.ts");
  writeFileSync(quick, readFileSync(quick, "utf8").replace(/^title: .*$/m, "title: Shop's quick one"));
  writeFileSync(projectFile, readFileSync(projectFile, "utf8").replace('run: "npm test"', 'run: "node --test"'));
  const before = [quick, projectFile, join(own, "ticket-to-merge-request.yaml")].map((p) => readFileSync(p));
  const again = await setup(tmp);
  assert.equal(again.code, 0, again.out);
  assert.deepEqual([quick, projectFile, join(own, "ticket-to-merge-request.yaml")].map((p) => readFileSync(p)), before);
  assert.match(again.out, /kept factory\/workflows\/shop\/quick-merge-request\.yaml \(exists; not overwritten\)/);
  assert.match(again.out, /kept factory\/projects\/shop\.ts/);
  assert.doesNotMatch(again.out, /^copied /m);
  const edited = (await loadDefinitions(tmp, { dirty: true })).definitions;
  assert.equal(edited.projectWorkflows!.shop!["shop-quick-merge-request"]!.title, "Shop's quick one");
  assert.equal(edited.projects.shop!.gates[0]!.run, "node --test");
});

test("project setup refuses an id that is not a slug and writes nothing", async (t) => {
  const tmp = scratch(t);
  const bad = await setup(tmp, "Bad_Id");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /project id "Bad_Id"/);
  assert.ok(!existsSync(join(tmp, "factory/workflows/Bad_Id")));
  assert.ok(!existsSync(join(tmp, "factory/projects/Bad_Id.ts")));
});

test("project setup writes into a plain factory folder and says nothing about committing", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "project-setup-plain-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const plain = join(tmp, "plain");
  cpSync(join(ROOT, "factory"), plain, { recursive: true, filter: (src) => src !== join(ROOT, "factory", "bench") });
  const env = { ...process.env, CONVEYOR_HOME: "", NODE_TEST_CONTEXT: "" };
  const done = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, [CLI, "project", "setup", "shop", "--repo", "../shop", "--factory", plain, "--data", join(tmp, "data")], { env },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }));
  });
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(readdirSync(join(plain, "workflows/shop")).sort(), ["careful-development.yaml", "quick-merge-request.yaml", "ticket-to-merge-request.yaml"]);
  assert.ok(existsSync(join(plain, "projects/shop.ts")));
  assert.match(readFileSync(join(plain, "projects/shop.ts"), "utf8"), /in workflows\/shop\//);
  assert.ok(!existsSync(join(plain, "factory")));
  assert.match(done.out, /^copied workflows\/shop\/ticket-to-merge-request\.yaml$/m);
  assert.match(done.out, /^copied projects\/shop\.ts$/m);
  assert.match(done.out, /^next: edit the gates$/m);
  assert.doesNotMatch(done.out, /commit/);

  const defs = (await loadDefinitions(plain)).definitions;
  assert.deepEqual(defs.loadErrors, []);
  assert.deepEqual(validate(defs), []);
  assert.deepEqual(Object.keys(defs.projectWorkflows!.shop!).sort(), ["shop-careful-development", "shop-quick-merge-request", "shop-ticket-to-merge-request"]);
  assert.equal(selectWorkflow(defs.projects.shop!, parseTicket({ id: "T-1", title: "x" })), "shop-ticket-to-merge-request");
});
