// Intent: "I want to be able to communicate a workflow via YAML or Typescript for a project." YAML is the default form and
// TypeScript still loads; a YAML workflow loads with the same checks, every error names its file, and the shipped
// workflows are all YAML.
import assert from "node:assert/strict";
import { readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { capture, loadDefinitions, preflight, validate } from "@conveyor/kernel";
import { commitAll, sandbox, write } from "./support.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

test("the shipped workflows are all YAML, load without errors and validate", async () => {
  assert.deepEqual(readdirSync(join(ROOT, "factory", "workflows")).filter((n) => /\.(ts|js|mjs)$/.test(n)), []);
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  assert.deepEqual(definitions.loadErrors, []);
  assert.deepEqual(validate(definitions), []);
  assert.deepEqual(Object.keys(definitions.workflows).sort(), [
    "careful-development", "quick-merge-request", "revise-and-merge-base", "revise-and-merge-base-browser", "revise-catch-up",
    "revise-merge-request", "revise-merge-request-browser", "security-update", "ticket-to-merge-request", "ticket-to-merge-request-browser",
  ]);
});

test("the new-ticket planners can answer with wait_for; revisions cannot", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  type Out = { properties?: { [k: string]: { items?: { required?: string[]; additionalProperties?: boolean } } }; required?: string[] };
  const out = (flow: string, step: string) => (definitions.workflows[flow]!.steps[step] as unknown as { out?: Out }).out;
  for (const flow of ["ticket-to-merge-request", "careful-development", "quick-merge-request", "ticket-to-merge-request-browser"]) {
    const steps = ["plan", "refine", ...(flow === "quick-merge-request" ? [] : ["replan"])];
    for (const step of steps) {
      const schema = out(flow, step)!;
      const field = schema.properties?.wait_for;
      assert.ok(field, `${flow}.${step}`);
      assert.deepEqual(field.items?.required, ["ticket", "why"]);
      assert.equal(field.items?.additionalProperties, false);
      assert.ok(!schema.required?.includes("wait_for"));
    }
  }
  const revisions = Object.keys(definitions.workflows).filter((id) => id.startsWith("revise-"));
  assert.ok(revisions.length);
  for (const flow of revisions) {
    for (const [name, step] of Object.entries(definitions.workflows[flow]!.steps)) {
      if (step.kind === "agent") assert.equal(out(flow, name)?.properties?.wait_for, undefined, `${flow}.${name}`);
    }
  }
});

const EVERY = `id: every-kind
title: Every kind
steps:
  setup: { kind: command, run: node --version, timeout: 1m, retries: 1, backoff: 5s }
  verify: { kind: gate, gates: [{ name: test, run: node --test, report: { format: junit, path: junit.xml } }], record: baseline }
  write:
    kind: agent
    agent: { name: writer, model: claude-opus-5-5, prompt: { file: implementer.md }, tools: [Read], mcp: [], limits: { turns: 5, minutes: 3 }, atTurnLimit: Stop now. }
    in: [setup]
    out: { type: object }
    continues: 1
    pictures: look
    optional: true
    revises: setup
  ask: { kind: mcp, server: tracker, tool: lookup, args: { q: 1 } }
  approve: { kind: human, question: Go?, choices: [yes, no] }
  fixup: { kind: agent, agent: implementer }
  look: { kind: browser, in: [write], checks: true, judge: reviewer }
  merge: { kind: update }
  deliver: { kind: deliver, in: [write] }
flow:
  - setup
  - branch: { on: setup.ok, cases: { "yes": [ask] }, else: [{ stop: failed }] }
  - loop: { step: verify, onFail: fixup, max: 2, asks: [{ gate: verify, step: approve, when: { field: verify.x, op: notEmpty } }], giveUp: { field: verify.y, op: eq, value: true } }
  - settle: { update: merge, check: verify, fix: fixup, review: write, until: { field: write.ok, op: empty }, max: 1 }
  - look
  - deliver
`;

test("a YAML file covers every step kind and flow node, and a project's folder takes .yml", async () => {
  const box = sandbox();
  write(box.factory, { "factory/workflows/every.yaml": EVERY, "factory/workflows/greeter/own.yml": "id: own\ntitle: Own\nsteps: { go: { kind: command, run: 'true' } }\nflow: [go]\n" });
  commitAll(box.factory, "test: yaml");
  const defs = (await loadDefinitions(box.factory)).definitions;
  assert.deepEqual(defs.loadErrors, []);
  const flow = defs.workflows["every-kind"]!;
  assert.deepEqual(Object.values(flow.steps).map((s) => s.kind), ["command", "gate", "agent", "mcp", "human", "agent", "browser", "update", "deliver"]);
  const write_ = flow.steps.write as { agent: { name: string; prompt: { text?: string } }; timeout: string; in: string[] };
  assert.equal(write_.agent.name, "writer");
  assert.equal(write_.timeout, "4m");
  assert.ok(write_.agent.prompt.text);
  assert.deepEqual(flow.steps.fixup, { ...flow.steps.fixup, in: [], timeout: "31m" });
  assert.equal((flow.steps.look as { judge: { name: string } }).judge.name, "reviewer");
  assert.deepEqual((flow.flow[2] as { loop: { onFail: string[] } }).loop.onFail, ["fixup"]);
  assert.deepEqual(flow.flow[1], { branch: { on: "setup.ok", cases: { yes: ["ask"] }, else: [{ stop: "failed" }] } });
  assert.equal(defs.agents.writer?.name, "writer");
  assert.equal(defs.projectWorkflows!.greeter!.own!.id, "own");
  assert.equal(Object.hasOwn(defs.workflows, "own"), false);
});

test("a YAML error names its file", async () => {
  const box = sandbox();
  const ok = (id: string, extra = "") => `id: ${id}\ntitle: T\nsteps: { go: { kind: command, run: 'true' } }\nflow: [go]\n${extra}`;
  write(box.factory, {
    "factory/workflows/broken.yaml": "id: [a\n",
    "factory/workflows/twice.yaml": "id: a\nid: b\n",
    "factory/workflows/agent.yaml": "id: x\ntitle: X\nsteps: { a: { kind: agent, agent: nobody } }\nflow: [a]\n",
    "factory/workflows/kind.yaml": "id: x\ntitle: X\nsteps: { a: { kind: dance } }\nflow: [a]\n",
    "factory/workflows/key.yaml": "id: x\ntitle: X\nsteps: { a: { kind: command, run: 'true', colour: red } }\nflow: [a]\n",
    "factory/workflows/top.yaml": ok("top", "colour: red\n"),
    "factory/workflows/type.yaml": ok("typed", "type: agent\n"),
    "factory/workflows/base.yaml": "id: x\ntitle: X\nextends: nowhere\n",
    "factory/workflows/insert.yaml": "id: x\ntitle: X\nextends: fix-and-test\ninsert: [{ id: more, before: missing, step: { kind: update } }]\n",
    "factory/workflows/same.yaml": "---\n" + ok("fine") + "---\n" + ok("fix-and-test"),
  });
  commitAll(box.factory, "test: broken yaml");
  const errors = (await loadDefinitions(box.factory)).definitions.loadErrors;
  const has = (pattern: RegExp) => assert.ok(errors.some((e) => pattern.test(e)), `${pattern}\n${errors.join("\n")}`);
  has(/^factory\/workflows\/broken\.yaml: .*line \d+, column \d+/);
  has(/^factory\/workflows\/twice\.yaml: .*unique/i);
  has(/^factory\/workflows\/agent\.yaml: step "a": agent "nobody" is not defined/);
  has(/^factory\/workflows\/kind\.yaml: step "a": unknown kind "dance"/);
  has(/^factory\/workflows\/key\.yaml: step "a": unknown key "colour"/);
  has(/^factory\/workflows\/top\.yaml: a workflow: unknown key "colour"/);
  has(/^factory\/workflows\/type\.yaml: type must be "workflow", not "agent"/);
  has(/^factory\/workflows\/base\.yaml: workflow "x" extends unknown workflow "nowhere"/);
  has(/^factory\/workflows\/insert\.yaml: extend x: fix-and-test has no step "missing"/);
  has(/^factory\/workflows\/same\.yaml: workflow "fix-and-test" is defined twice/);
  assert.equal(errors.length, 10, errors.join("\n"));
});

test("a YAML flow that names a missing step loads, and validate says so", async () => {
  const box = sandbox();
  write(box.factory, { "factory/workflows/gap.yaml": "id: gap\ntitle: Gap\nsteps: { go: { kind: command, run: 'true' } }\nflow: [go, gone]\n" });
  commitAll(box.factory, "test: a gap");
  const defs = (await loadDefinitions(box.factory)).definitions;
  assert.deepEqual(defs.loadErrors, []);
  assert.ok(validate(defs).some((e) => /workflow "gap".*"gone"/.test(e)), validate(defs).join("\n"));
});

test("a linked YAML file in factory/ is refused", async () => {
  const box = sandbox();
  write(box.factory, { "elsewhere.yaml": "id: far\ntitle: Far\nsteps: {}\nflow: []\n" });
  symlinkSync("../../elsewhere.yaml", join(box.factory, "factory", "workflows", "far.yaml"));
  commitAll(box.factory, "test: a link");
  await assert.rejects(loadDefinitions(box.factory), /factory\/workflows\/far\.yaml: links and submodules are not allowed/);
});

// Intent: CNV-130 - "A pre-flight step kind, valid in TypeScript and YAML workflows."
test("a YAML preflight step builds the same data as preflight(), and an unknown key on it is refused", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/workflows/site.yaml": "id: site\ntitle: Site\nsteps: { check: { kind: preflight }, slow: { kind: preflight, timeout: 5m } }\nflow: [check, slow]\n",
    "factory/workflows/odd.yaml": "id: odd\ntitle: Odd\nsteps: { check: { kind: preflight, snapshot: /tmp } }\nflow: [check]\n",
  });
  commitAll(box.factory, "test: preflight yaml");
  const { definitions } = await loadDefinitions(box.factory);
  assert.deepEqual(definitions.workflows.site!.steps, { check: preflight(), slow: preflight({ timeout: "5m" }) });
  assert.deepEqual(preflight(), { kind: "preflight", timeout: "2m" });
  assert.deepEqual(definitions.loadErrors, ['factory/workflows/odd.yaml: step "check": unknown key "snapshot"']);
});

// Intent: CNV-133 - "The step is valid in TypeScript and YAML workflows."
test("YAML capture steps build the same data as capture(), and an unknown key on one is refused", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/workflows/pictures.yaml": "id: pictures\ntitle: Pictures\nsteps: { before: { kind: capture }, after: { kind: capture, compare: before } }\nflow: [before, after]\n",
    "factory/workflows/odd.yaml": "id: odd\ntitle: Odd\nsteps: { before: { kind: capture, pages: [home] } }\nflow: [before]\n",
  });
  commitAll(box.factory, "test: capture yaml");
  const { definitions } = await loadDefinitions(box.factory);
  assert.deepEqual(definitions.workflows.pictures!.steps, { before: capture(), after: capture({ compare: "before" }) });
  assert.deepEqual(capture({ compare: "before" }), { kind: "capture", timeout: "30m", compare: "before" });
  assert.deepEqual(definitions.loadErrors, ['factory/workflows/odd.yaml: step "before": unknown key "pages"']);
});
