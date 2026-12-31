// Intent: CNV-136 - a shared workflow with `vendor` delivers thousands of vendor files: deleted test files, a changed
// licence file and a large change pass only with its rule modes, and a likely secret only warns. Only a shared workflow
// may hold it; it names a site-update step and a risk report, which every deliver step is given. Code workflows keep the
// project's own rules, and a vendor delivery takes no revisions. Real git.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  command, deliver, evaluate, extend, loadDefinitions, siteUpdate, takesRevisions, validate, vendorRules, workflow, yamlWorkflow,
  type Definitions, type RuleSettings, type Ticket, type Workflow,
} from "@conveyor/kernel";
import { stepInput } from "../src/input.ts";
import { commitAll, git, sandbox, write } from "./support.ts";
import { scratch } from "./scratch.ts";
import { rmSync } from "node:fs";
import { join } from "node:path";

async function vendorChange(extra: { [path: string]: string } = {}) {
  const dir = scratch("vendor");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "test/a.test.js": "test\n", "src/b.spec.ts": "spec\n", "wp-content/plugins/x/LICENSE.txt": "GPL 2\n", "index.php": "<?php\n" });
  const base = commitAll(dir, "chore: start");
  rmSync(join(dir, "test/a.test.js"));
  rmSync(join(dir, "src/b.spec.ts"));
  const files: { [path: string]: string } = { "wp-content/plugins/x/LICENSE.txt": "GPL 3\n", "wp-content/plugins/x/big.js": "x".repeat(2_000_000), ...extra };
  for (let i = 0; i < 40; i++) files[`wp-content/plugins/x/f${i}.php`] = "<?php echo 1;\n".repeat(40);
  write(dir, files);
  const head = commitAll(dir, "update");
  return (settings: RuleSettings) => evaluate(dir, base, head, { settings, allowed: [] });
}

test("deleted test files, a changed licence file and a large change are blocked, and pass only with the vendor modes", async () => {
  const check = await vendorChange();
  const plain = await check({});
  assert.deepEqual(plain.blocked, ["protected-path", "change-size", "deleted-test", "binary-or-large"]);
  assert.ok(plain.findings.some((f) => f.rule === "protected-path" && f.path === "wp-content/plugins/x/LICENSE.txt"));
  assert.deepEqual(plain.findings.filter((f) => f.rule === "deleted-test").map((f) => f.path).sort(), ["src/b.spec.ts", "test/a.test.js"]);
  const vendor = await check(vendorRules({}));
  assert.deepEqual(vendor.blocked, []);
  assert.deepEqual(vendor.findings, []);
});

test("a likely secret in a vendor delivery only warns", async () => {
  const check = await vendorChange({ "wp-content/plugins/x/config.php": `<?php $k = "${"sk-"}${"a1B2".repeat(6)}";\n` });
  const found = await check(vendorRules({ modes: { secret: "block" } }));
  assert.deepEqual(found.blocked, []);
  assert.deepEqual(found.findings.map((f) => `${f.rule}:${f.mode}:${f.path}`), ["secret:warn:wp-content/plugins/x/config.php"]);
});

const vendorFlow = (changes: Partial<{ result: string; risk: string; in: string[]; plan: boolean }> = {}): Workflow => workflow("site-vendor", {
  title: "Site vendor update",
  steps: {
    update: siteUpdate(),
    risk: command("true", { timeout: "1m" }),
    ...(changes.plan && { plan: command("true", { timeout: "1m" }) }),
    deliver: deliver({ in: changes.in ?? ["update", "risk"], timeout: "5m" }),
  },
  flow: ["update", "risk", ...(changes.plan ? ["plan"] : []), "deliver"],
  vendor: { result: changes.result ?? "update", risk: changes.risk ?? "risk" },
});

let valid: Definitions;
before(async () => {
  valid = (await loadDefinitions(sandbox().factory)).definitions;
});
const errorsWith = (flow: Workflow, own = false) => {
  const d = structuredClone(valid);
  if (own) d.projectWorkflows = { ...d.projectWorkflows, greeter: { [flow.id]: flow } };
  else d.workflows[flow.id] = flow;
  return validate(d);
};

test("only a shared workflow may deliver vendor updates", () => {
  assert.deepEqual(errorsWith(vendorFlow()), []);
  assert.ok(errorsWith(vendorFlow(), true).includes(
    'factory/workflows/greeter/: workflow "site-vendor" delivers vendor updates; only a shared workflow in factory/workflows/ may',
  ));
});

test("vendor names a site-update step and a risk step, which each deliver step is given, and no plan", () => {
  assert.match(errorsWith(vendorFlow({ result: "risk" })).join("\n"), /vendor.result "risk" is not a site-update step/);
  assert.match(errorsWith(vendorFlow({ risk: "nothing" })).join("\n"), /vendor.risk "nothing" is not another step/);
  assert.match(errorsWith(vendorFlow({ in: ["update"] })).join("\n"), /step "deliver" delivers vendor updates and its "in" lacks "risk"/);
  assert.match(errorsWith(vendorFlow({ in: ["risk"] })).join("\n"), /its "in" lacks "update"/);
  assert.deepEqual(errorsWith(vendorFlow({ in: ["update", "risk?"] })), []);
  assert.match(errorsWith(vendorFlow({ plan: true })).join("\n"), /delivers vendor updates and has a step "plan"/);
});

test("the YAML vendor key loads, and a variant keeps it", () => {
  const flow = yamlWorkflow({
    id: "site-vendor", title: "Site vendor update", vendor: { result: "update", risk: "risk" },
    steps: { update: { kind: "site-update" }, risk: { kind: "command", run: "true", timeout: "1m" }, deliver: { kind: "deliver", in: ["update", "risk"] } },
    flow: ["update", "risk", "deliver"],
  }, { agents: {}, workflow: () => undefined });
  assert.deepEqual(flow.vendor, { result: "update", risk: "risk" });
  assert.throws(() => yamlWorkflow({ ...flow, vendor: { result: "update", risk: "risk", plan: "x" } }, { agents: {}, workflow: () => undefined }), /vendor: unknown key "plan"/);
  const variant = yamlWorkflow({ id: "site-vendor-2", title: "Again", extends: "site-vendor" }, { agents: {}, workflow: () => flow });
  assert.deepEqual(variant.vendor, flow.vendor);
  assert.deepEqual(extend("v3", flow, {}).vendor, flow.vendor);
  assert.equal(extend("v4", valid.workflows["agent-change"]!, {}).vendor, undefined);
});

test("a vendor deliver step is given the vendor modes and its steps; a code workflow, the project's own settings", () => {
  const project = { ...valid.projects["greeter"]!, rules: { modes: { secret: "block" as const }, maxFiles: 5 } };
  const ticket = { id: "T-1", title: "Update", body: "", comments: [], labels: [] } as unknown as Ticket;
  const input = stepInput(vendorFlow(), project, ticket, [], "deliver");
  assert.deepEqual(input.rules, { settings: vendorRules(project.rules), allowed: [] });
  assert.deepEqual((input.rules as unknown as { settings: RuleSettings }).settings.modes, {
    secret: "warn", "protected-path": "off", "change-size": "off", "deleted-test": "off", "binary-or-large": "off",
  });
  assert.deepEqual(input.vendor, { result: "update", risk: "risk" });

  const code = valid.workflows["agent-change"]!;
  const deliverStep = Object.entries(code.steps).find(([, s]) => s.kind === "deliver")![0];
  const plain = stepInput(code, project, ticket, [], deliverStep);
  assert.deepEqual((plain.rules as unknown as { settings: RuleSettings }).settings, project.rules);
  assert.equal(plain.vendor, undefined);
});

test("a vendor workflow takes no revisions; any other does", () => {
  assert.equal(takesRevisions(vendorFlow()), false);
  assert.equal(takesRevisions(valid.workflows["agent-change"]), true);
  assert.equal(takesRevisions(undefined), true);
});
