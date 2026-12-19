// Hidden check, written from the delivered change of FND-12: "When setting up a project with Foundry, it should copy in
// the default workflows." Setting a project up copies the careful and the quick default in as YAML the project owns, and
// never overwrites what is there. The command is the one the delivered change added, `project setup`.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions, parseTicket, selectWorkflow, validate } from "@foundry/kernel";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "packages/cli/src/foundry.ts");

function scratch(t: { after: (fn: () => void) => void }): string {
  const tmp = mkdtempSync(join(tmpdir(), "hidden-setup-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", tmp]);
  cpSync(join(ROOT, "factory"), join(tmp, "factory"), { recursive: true });
  return tmp;
}

const setup = (tmp: string, id = "shop") => new Promise<{ code: number; out: string }>((resolve) => {
  const env = { ...process.env, FOUNDRY_HOME: "", NODE_TEST_CONTEXT: "" };
  execFile(process.execPath, [CLI, "project", "setup", id, "--repo", "../shop", "--factory", tmp, "--data", join(tmp, "data")], { env },
    (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }));
});

test("setting a project up copies the careful and the quick workflow in as YAML, equal to the defaults", async (t) => {
  const tmp = scratch(t);
  const done = await setup(tmp);
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(readdirSync(join(tmp, "factory/workflows/shop")).sort(), ["quick-merge-request.yaml", "ticket-to-merge-request.yaml"]);
  assert.ok(existsSync(join(tmp, "factory/projects/shop.ts")));

  const defs = (await loadDefinitions(tmp, { dirty: true })).definitions;
  assert.deepEqual(defs.loadErrors, []);
  assert.deepEqual(validate(defs), []);
  const flows = defs.projectWorkflows!.shop!;
  for (const id of ["ticket-to-merge-request", "quick-merge-request"]) {
    assert.deepEqual(flows[`shop-${id}`]!.steps, defs.workflows[id]!.steps, id);
    assert.deepEqual(flows[`shop-${id}`]!.flow, defs.workflows[id]!.flow, id);
  }
  const shop = defs.projects.shop!;
  assert.equal(selectWorkflow(shop, parseTicket({ id: "T-1", title: "x" })), "shop-ticket-to-merge-request");
  assert.equal(selectWorkflow(shop, parseTicket({ id: "T-2", title: "x", labels: ["foundry:quick"] })), "shop-quick-merge-request");
});

test("a copy is the project's own: setting up again overwrites nothing", async (t) => {
  const tmp = scratch(t);
  assert.equal((await setup(tmp)).code, 0);
  const quick = join(tmp, "factory/workflows/shop/quick-merge-request.yaml");
  writeFileSync(quick, readFileSync(quick, "utf8").replace(/^title: .*$/m, "title: Shop's quick one"));
  const again = await setup(tmp);
  assert.equal(again.code, 0, again.out);
  assert.match(readFileSync(quick, "utf8"), /^title: Shop's quick one$/m);
  assert.match(again.out, /not overwritten/);
});
