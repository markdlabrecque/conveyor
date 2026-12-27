// Intent: "A project can list several workflows and pick per ticket", "a lighter quick-and-dirty workflow beside the
// careful default", and "custom workflows belong to one project, not shared". Existing single `workflow:` projects
// keep working unchanged.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import {
  Engine, loadDefinitions, selectWorkflow, SqliteJournal, validate, workflowOf, workflowsOf, type Definitions, type Ticket,
} from "@conveyor/kernel";
import { commitAll, sandbox, write } from "./support.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const ticket = (labels: string[] = []): Ticket => ({ id: "WF-1", title: "Trim", body: "", comments: [], labels, priority: 3 });

const CAREFUL = `import { extend } from "@conveyor/kernel";
import fixAndTest from "../fix-and-test.ts";

export default extend("greeter-careful", fixAndTest, {});
`;
const GREETER = `import { project } from "@conveyor/kernel";

export default project("greeter", {
  repo: "../greeter",
  environment: "node-24",
  gates: [{ name: "test", run: "env -u NODE_TEST_CONTEXT node --test" }],
  workflow: "fix-and-test",
  workflows: ["fix-and-test", "greeter-careful"],
  labels: { careful: "greeter-careful" },
});
`;

let box: ReturnType<typeof sandbox>;
let plain: Definitions;
let owned: Definitions;
before(async () => {
  box = sandbox();
  plain = (await loadDefinitions(box.factory)).definitions;
  write(box.factory, { "factory/workflows/greeter/careful.ts": CAREFUL, "factory/projects/greeter.ts": GREETER });
  commitAll(box.factory, "feat: greeter's own careful workflow");
  owned = (await loadDefinitions(box.factory)).definitions;
});

test("a project with one workflow and labels works as before", () => {
  assert.deepEqual(plain.projectWorkflows, {});
  assert.deepEqual(validate(plain), []);
  const greeter = plain.projects.greeter!;
  assert.equal(selectWorkflow(greeter, ticket()), "fix-and-test");
  assert.equal(selectWorkflow(greeter, ticket(["documentation"])), "docs-change");
  assert.deepEqual(workflowsOf(greeter), ["fix-and-test", "docs-change"]);
});

test("a project's own workflow is seen by that project alone", () => {
  assert.deepEqual(validate(owned), []);
  assert.equal(Object.hasOwn(owned.workflows, "greeter-careful"), false);
  assert.equal(workflowOf(owned, "greeter", "greeter-careful")?.id, "greeter-careful");
  assert.equal(workflowOf(owned, "handbook", "greeter-careful"), undefined);
  assert.equal(workflowOf(owned, "handbook", "fix-and-test")?.id, "fix-and-test");
  assert.equal(selectWorkflow(owned.projects.greeter!, ticket(["careful"])), "greeter-careful");
  assert.equal(selectWorkflow(owned.projects.greeter!, ticket()), "fix-and-test");
});

test("another project cannot pick a project's own workflow", () => {
  const d = structuredClone(owned);
  d.projects.handbook!.labels = { careful: "greeter-careful" };
  assert.ok(validate(d).includes(`project "handbook": workflow "greeter-careful" does not exist`), validate(d).join("\n"));
});

test("a project's workflows list is checked against its labels and itself", () => {
  const errorsAfter = (change: (d: Definitions) => void) => {
    const d = structuredClone(owned);
    change(d);
    return validate(d).join("\n");
  };
  assert.match(errorsAfter((d) => { d.projects.greeter!.labels = { docs: "docs-change" }; }),
    /project "greeter": label "docs" picks workflow "docs-change", which is not in the project's workflows/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.workflows = []; }), /project "greeter": workflows must be a list/);
  assert.match(errorsAfter((d) => { (d.projects.greeter as { workflows: unknown }).workflows = "fix-and-test"; }), /project "greeter": workflows must be a list/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.workflows = ["fix-and-test", "fix-and-test"]; }), /project "greeter": workflows must be a list/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.workflows = ["fix-and-test", "nowhere"]; }), /project "greeter": workflow "nowhere" does not exist/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.workflows = ["greeter-careful"]; d.projects.greeter!.labels = {}; }),
    /project "greeter": workflow "fix-and-test" is the default and must be in the project's workflows/);
  assert.match(errorsAfter((d) => { d.projectWorkflows!.nobody = {}; }), /factory\/workflows\/nobody\/: names no project/);
});

test("a project's own workflow may not take a shared id, and its folder holds only workflows", async () => {
  const other = sandbox();
  write(other.factory, {
    "factory/workflows/greeter/clash.ts": `import { extend } from "@conveyor/kernel";\nimport base from "../fix-and-test.ts";\nexport default extend("docs-change", base, {});\n`,
    "factory/workflows/handbook/env.ts": `import { environment } from "@conveyor/kernel";\nexport default environment("other", { image: "node:24" });\n`,
  });
  commitAll(other.factory, "test: a clash");
  const errors = validate((await loadDefinitions(other.factory)).definitions).join("\n");
  assert.match(errors, /workflow "docs-change" of project "greeter" has the id of a shared workflow/);
  assert.match(errors, /factory\/workflows\/handbook\/env\.ts: only workflows belong in a project's workflow folder/);
});

test("convey export shows a project's own workflow only with that project", () => {
  const own = box.cli(["export", "greeter-careful", "--project", "greeter"]);
  assert.equal(own.code, 0, own.err);
  assert.equal(JSON.parse(own.out).id, "greeter-careful");
  assert.match(box.cli(["export", "greeter-careful", "--project", "handbook"]).err, /workflow "greeter-careful" does not exist/);
  assert.match(box.cli(["export", "greeter-careful"]).err, /workflow "greeter-careful" does not exist/);
});

test("a run of a ticket labelled for a project's own workflow records that workflow", async () => {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    const engine = new Engine({ store, dataDir: box.data });
    const loaded = await loadDefinitions(box.factory);
    const runId = await engine.createRun({ loaded, root: box.factory, project: "greeter", ticket: ticket(["careful"]) });
    assert.equal((await engine.manifest(runId)).workflow, "greeter-careful");
    assert.equal((await engine.bundle(runId)).workflow.id, "greeter-careful");
  } finally {
    await store.close();
  }
});

test("the repository's sample project offers the quick workflow by label", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  assert.deepEqual(validate(definitions).filter((e) => /workflow/.test(e)), []);
  const sample = definitions.projects.sample!;
  assert.ok(workflowsOf(sample).includes("quick-merge-request"));
  assert.equal(selectWorkflow(sample, ticket(["conveyor:quick"])), "quick-merge-request");
  assert.equal(selectWorkflow(sample, ticket()), "ticket-to-merge-request");
  const quick = definitions.workflows["quick-merge-request"]!;
  for (const step of ["approve", "review", "browse"]) assert.equal(Object.hasOwn(quick.steps, step), false, step);
  assert.equal(Object.values(quick.steps).some((s) => s.kind === "browser" || s.kind === "update"), false);
  const verify = quick.flow.find((n) => typeof n === "object" && "loop" in n && n.loop.step === "verify") as { loop: { max: number } };
  assert.equal(verify.loop.max, 1);
});

test("careful-development holds the standard workflow's steps, and always waits for a person at approve", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const careful = definitions.workflows["careful-development"]!;
  const standard = definitions.workflows["ticket-to-merge-request"]!;
  assert.equal(careful.title, "Careful development");
  const { approve: standardApprove, ...standardRest } = standard.steps;
  const { approve: carefulApprove, ...carefulRest } = careful.steps;
  assert.deepEqual(carefulRest, standardRest);
  assert.deepEqual({ ...standardApprove, auto: undefined }, { ...carefulApprove, auto: undefined });
  assert.equal(careful.steps.approve!.kind, "human");
  assert.equal(Object.hasOwn(careful.steps.approve!, "auto"), false);
  const approve = careful.flow.find((n) => typeof n === "object" && "loop" in n && n.loop.step === "approve") as { loop: { onFail: string | string[] } };
  assert.deepEqual([approve.loop.onFail].flat(), ["replan"]);
});

test("conveyor, fleet, pilot and sample run careful-development for tickets labelled conveyor:careful", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  assert.deepEqual(validate(definitions).filter((e) => /workflow/.test(e)), []);
  for (const id of ["conveyor", "fleet", "pilot", "sample"]) {
    const project = definitions.projects[id]!;
    assert.equal(selectWorkflow(project, ticket(["conveyor:careful"])), "careful-development", id);
    assert.equal(selectWorkflow(project, ticket()), "ticket-to-merge-request", id);
    assert.ok(workflowsOf(project).includes("careful-development"), id);
  }
  for (const id of ["registry", "seymour"]) {
    const project = definitions.projects[id];
    if (project) assert.equal(workflowsOf(project).includes("careful-development"), false, id);
  }
});

test("the browser workflow builds on careful-development and keeps its approve step", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const careful = definitions.workflows["careful-development"]!;
  const browser = definitions.workflows["ticket-to-merge-request-browser"]!;
  for (const step of Object.keys(careful.steps)) assert.ok(Object.hasOwn(browser.steps, step), step);
  assert.equal(browser.steps.approve!.kind, "human");
  assert.deepEqual(browser.steps.approve, careful.steps.approve);
  assert.ok(Object.values(browser.steps).some((s) => s.kind === "browser"));
});

test("the standard workflow approves an unprotected plan by itself and asks a repeated question again, at most 2 more times", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const careful = definitions.workflows["careful-development"]!;
  const standard = definitions.workflows["ticket-to-merge-request"]!;
  assert.equal((standard.steps.approve as { auto?: string }).auto, "unprotected");
  const asks = (flow: typeof standard.flow) => flow.find((n) => typeof n === "object" && "branch" in n && n.branch.on === "plan.needs_input");
  assert.deepEqual(asks(standard.flow), {
    branch: {
      on: "plan.needs_input",
      cases: {
        true: ["clarify", { loop: { step: "refine", onFail: ["clarify"], max: 2, until: { field: "refine.needs_input", op: "eq", value: false } } }],
        false: [],
      },
    },
  });
  assert.deepEqual(asks(careful.flow), { branch: { on: "plan.needs_input", cases: { true: ["clarify", "refine"], false: [] } } });
  const others = (flow: typeof standard.flow) => flow.filter((n) => n !== asks(flow));
  assert.deepEqual(others(standard.flow), others(careful.flow));
  for (const id of ["ticket-to-merge-request-browser", "quick-merge-request"]) {
    const approve = definitions.workflows[id]!.steps.approve;
    assert.equal(approve && Object.hasOwn(approve, "auto"), approve ? false : undefined, id);
  }
});
