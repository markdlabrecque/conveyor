// Intent: CNV-13 - "A workflows tab in the desktop app to see the available workflows for each project";
// "Per project: name, slug, default marker, which labels pick it"; "UI notes custom workflows are per project".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { after, before, test } from "node:test";
import type { Definitions, Project, Workflow } from "@conveyor/kernel";
import { serveView, workflowList } from "@conveyor/web";
import { sandbox } from "../../kernel/test/support.ts";
// @ts-expect-error The page's own script, served as it is.
import { WORKFLOWS_NOTE, workflowRows, workflowsPage } from "../page/workflows.js";

const flow = (id: string, extra: object = {}): Workflow => ({ type: "workflow", id, steps: {}, flow: [], ...extra });
const project = (id: string, extra: Partial<Project> & { workflows?: string[] }): Project =>
  ({ type: "project", id, repo: `../${id}`, environment: "node", gates: [], workflow: "build", ...extra });

const definitions = (): Definitions & { projectWorkflows: { [project: string]: { [id: string]: Workflow } } } => ({
  workflows: { build: flow("build", { title: "Build and test" }), docs: flow("docs") },
  projectWorkflows: { alpha: { hotfix: flow("hotfix") } },
  projects: {
    beta: project("beta", { paused: true, workflows: ["docs"] }),
    alpha: project("alpha", { workflows: ["docs"], labels: { urgent: "hotfix", documentation: "docs", "p0": "hotfix" } }),
  },
  agents: {}, environments: {}, mcp: {}, lock: null, loadErrors: [],
});

test("each project lists its default, shared and custom workflows with the labels that pick them", () => {
  const list = workflowList(definitions());
  assert.deepEqual(list.projects.map((p) => [p.id, p.paused]), [["alpha", false], ["beta", true]]);
  assert.deepEqual(list.projects[0]!.workflows, [
    { slug: "build", title: "Build and test", default: true, labels: [], source: "shared" },
    { slug: "docs", title: "docs", default: false, labels: ["documentation"], source: "shared" },
    { slug: "hotfix", title: "hotfix", default: false, labels: ["urgent", "p0"], source: "custom" },
  ]);
  assert.deepEqual(list.projects[1]!.workflows.map((w) => w.slug), ["build", "docs"]);
});

test("a workflow a project names but no table holds shows as missing", () => {
  const defs = definitions();
  defs.projects.beta!.labels = { bug: "nowhere" };
  const row = workflowList(defs).projects[1]!.workflows.find((w) => w.slug === "nowhere");
  assert.deepEqual(row, { slug: "nowhere", title: "nowhere", default: false, labels: ["bug"], source: "shared", missing: true });
});

let box: ReturnType<typeof sandbox>;
let url: string;
let close: () => void;
before(async () => {
  box = sandbox();
  const view = await serveView({ dataDir: box.data, factory: box.factory });
  url = view.url;
  close = () => view.server.close();
});
after(() => close());

const get = (path: string) => new Promise<{ status: number; body: string }>((done, failed) => {
  request(new URL(path, url), (response) => {
    let body = "";
    response.setEncoding("utf8").on("data", (c) => (body += c)).on("end", () => done({ status: response.statusCode!, body }));
  }).on("error", failed).end();
});

test("/api/workflows lists the factory's projects and their workflows", async () => {
  const response = await get("/api/workflows");
  assert.equal(response.status, 200);
  const data = JSON.parse(response.body);
  assert.deepEqual(data.projects.map((p: { id: string; workflows: { slug: string; default: boolean; labels: string[] }[] }) =>
    [p.id, p.workflows.map((w) => [w.slug, w.default, w.labels])]), [
    ["greeter", [["fix-and-test", true, []], ["docs-change", false, ["documentation"]]]],
    ["handbook", [["docs-change", true, []]]],
  ]);
  assert.equal((await get("/workflows.js")).status, 200);
});

test("the page has a Workflows tab, and the page says custom workflows are not shared", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(html, /<a href="#\/workflows" id="nav-workflows">Workflows<\/a>/);
  const list = workflowList(definitions());
  assert.deepEqual(workflowRows(list.projects[0]), [
    ["Build and test", "build", "✓", "—", "Shared"],
    ["docs", "docs", "", "documentation", "Shared"],
    ["hotfix", "hotfix", "", "urgent, p0", "Custom to this project"],
  ]);

  type Node = { tag: string; children: (Node | string)[]; setAttribute(): void; append(...c: (Node | string)[]): void };
  const text = (node: Node | string): string => (typeof node === "string" ? node : node.children.map(text).join(" "));
  const document = {
    createElement: (tag: string): Node => {
      const node: Node = { tag, children: [], setAttribute() {}, append: (...c) => node.children.push(...c) };
      return node;
    },
  };
  Object.assign(globalThis, { document });
  try {
    const shown = (workflowsPage(list) as Node[]).map(text).join(" ");
    assert.ok(shown.includes(WORKFLOWS_NOTE));
    assert.match(WORKFLOWS_NOTE, /not shared.*copy its file into that project's workflows by hand/);
    assert.match(shown, /beta  · paused/);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});
