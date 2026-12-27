// Intent: CNV-13 - "A workflows tab in the desktop app to see the available workflows for each project";
// "Per project: name, slug, default marker, which labels pick it"; "UI notes custom workflows are per project".
// CNV-69 - "Show each workflow as a line of steps": one card per workflow, its steps from the loaded definitions, who does
// each, how often a failure sends it back, which projects use it; an open step stays open when the page refreshes itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { loadDefinitions, type Definitions, type Project, type Workflow } from "@conveyor/kernel";
import { lineStops, serveView, workflowList, type WorkflowList } from "@conveyor/web";
import { sandbox } from "../../kernel/test/support.ts";
import careful from "../../../factory/workflows/careful-development.ts";
import quick from "../../../factory/workflows/quick-merge-request.ts";
import standard from "../../../factory/workflows/ticket-to-merge-request.ts";
// @ts-expect-error The page's own script, served as it is.
import { columns, explain, WORKFLOWS_NOTE, workflowsPage } from "../page/workflows.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
// The browser workflow is YAML, so it comes from the repository's loaded definitions.
const { definitions: shipped } = await loadDefinitions(ROOT, { dirty: true });
const browser = shipped.workflows["ticket-to-merge-request-browser"]!;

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
  assert.deepEqual(data.lines.map((l: { slug: string; projects: { id: string }[]; stops: unknown[] }) =>
    [l.slug, l.projects.map((p) => p.id), l.stops.length > 0]), [
    ["docs-change", ["greeter", "handbook"], true],
    ["fix-and-test", ["greeter"], true],
  ]);
  assert.equal((await get("/workflows.js")).status, 200);
});

test("the factory's own workflows give their steps, who does each and where a failure sends them", () => {
  const brief = (flow: Workflow) => lineStops(flow).map((s) => [s.id, s.who, s.back ? `${s.back.step} ${s.back.max}` : "", s.asks ? "asks" : "", s.auto ? "auto" : ""].join(" ").replace(/ +/g, " ").trim());
  const line = ["baseline machine", "plan agent", "approve person replan 2", "implement agent", "verify machine fix 2 asks"];
  const tail = ["review agent rework 1", "update machine mend 2", "deliver machine"];
  // The standard workflow asks a repeated question again, and approves a plan with no protected files by itself.
  assert.deepEqual(brief(standard), ["baseline machine", "plan agent clarify 2", "approve person replan 2 auto", ...line.slice(3), ...tail]);
  assert.deepEqual(brief(careful), [...line, ...tail]);
  assert.deepEqual(brief(browser), [...line, "browse machine fix 2", "checks machine fix 2", ...tail]);
  assert.deepEqual(brief(quick), ["baseline machine", "plan agent", "implement agent", "verify machine fix 1 asks", "deliver machine"]);
});

test("a shared workflow is one line with every project that lists it; the same custom slug in two projects is two lines", () => {
  const defs = definitions();
  defs.projectWorkflows.beta = { hotfix: flow("hotfix") };
  defs.projects.beta!.labels = { urgent: "hotfix" };
  const lines = workflowList(defs).lines;
  assert.deepEqual(lines.map((l) => [l.slug, l.source, l.projects.map((p) => [p.id, p.paused, p.default, p.labels.join(",")])]), [
    ["build", "shared", [["alpha", false, true, ""], ["beta", true, true, ""]]],
    ["docs", "shared", [["alpha", false, false, "documentation"], ["beta", true, false, ""]]],
    ["hotfix", "custom", [["alpha", false, false, "urgent,p0"]]],
    ["hotfix", "custom", [["beta", true, false, "urgent"]]],
  ]);
});

// lineStops reads only each step's kind.
const lint = (): Workflow => flow("linted", {
  steps: { plan: { kind: "agent" }, implement: { kind: "agent" }, lint: { kind: "gate" }, approve: { kind: "human" }, deliver: { kind: "deliver" } },
  flow: ["plan", "implement", "lint", "deliver"],
});

test("a step the page does not know keeps its place in the line and the columns, and says who does it", () => {
  const stops = lineStops(lint());
  assert.deepEqual(stops.map((s) => [s.id, s.who]), [["plan", "agent"], ["implement", "agent"], ["lint", "machine"], ["deliver", "machine"]]);
  const lines = [{ stops }, { stops: lineStops(browser) }];
  assert.deepEqual(columns(lines), ["baseline", "plan", "approve", "implement", "lint", "verify", "browse", "checks", "review", "update", "deliver"]);
  assert.deepEqual(columns([{ stops }]), ["plan", "implement", "lint", "deliver"]);
  assert.equal(explain(stops[2]).does, "Conveyor runs this step.");
  assert.deepEqual(explain({ id: "sign", who: "person", back: { step: "redo", max: 1 } }), { does: "Waits for a person.", ifs: ["If it fails, it goes back to redo, once."] });
  assert.deepEqual(explain(lineStops(quick)[3]).ifs, [
    "If they fail, an agent fixes the change and they run again, once.",
    "If the change touches a protected file the plan did not list, a person is asked.",
  ]);
  assert.match(explain(lineStops(standard)[2]).ifs[0], /at most 2 times/);
  assert.equal(explain(lineStops(standard)[2]).does,
    "Goes on by itself when the plan lists no protected files; otherwise a person approves the plan, or rejects it with a reason.");
  assert.equal(explain(lineStops(careful)[2]).does, "A person approves the plan, or rejects it with a reason.");
  assert.deepEqual(explain(lineStops(standard)[1]).ifs, [
    "If the plan has a question, it waits for an answer, then the plan is made again with it.",
    "If the plan still has a question, it asks again, at most 2 times, then a person is needed.",
  ]);
  assert.equal(explain(lineStops(careful)[1]).ifs.length, 1);
});

/** A stand-in for the page's document: enough of the DOM for the Workflows page, and clicks through stored listeners. */
type Node = {
  tag: string; children: (Node | string)[]; parent?: Node; attributes: { [name: string]: string }; styles: { [name: string]: string };
  listeners: { [type: string]: (() => void)[] };
  setAttribute(name: string, value: string): void; getAttribute(name: string): string | undefined; append(...c: (Node | string)[]): void;
  remove(): void; addEventListener(type: string, listener: () => void): void; style: { setProperty(name: string, value: string): void };
};
const text = (node: Node | string): string => (typeof node === "string" ? node : node.children.map(text).join(" "));
const all = (node: Node | string, keep: (n: Node) => boolean): Node[] =>
  typeof node === "string" ? [] : [...(keep(node) ? [node] : []), ...node.children.flatMap((c) => all(c, keep))];
const createElement = (tag: string): Node => {
  const node: Node = {
    tag, children: [], attributes: {}, styles: {}, listeners: {},
    setAttribute: (name, value) => { node.attributes[name] = String(value); },
    getAttribute: (name) => node.attributes[name],
    append: (...c) => {
      for (const child of c) {
        if (typeof child !== "string") { child.remove(); child.parent = node; }
        node.children.push(child);
      }
    },
    remove: () => {
      if (node.parent) node.parent.children = node.parent.children.filter((c) => c !== node);
      delete node.parent;
    },
    addEventListener: (type, listener) => { (node.listeners[type] ??= []).push(listener); },
    style: { setProperty: (name, value) => { node.styles[name] = value; } },
  };
  return node;
};
const drawn = (data: WorkflowList) => {
  Object.assign(globalThis, { document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag) } });
  try {
    return workflowsPage(data) as Node[];
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
};

test("the page has a Workflows tab, and draws a card per workflow with its projects and the note that custom workflows are not shared", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(html, /<a href="#\/workflows" id="nav-workflows">Workflows<\/a>/);
  const defs = definitions();
  defs.workflows.build = { ...standard, id: "build", title: "Build and test" };
  defs.workflows.docs = { ...quick, id: "docs" };
  defs.projects.beta!.labels = { bug: "nowhere" };
  defs.loadErrors.push("bad.ts: it broke");
  const page = drawn(workflowList(defs));
  const shown = page.map(text).join(" ");
  assert.equal(text(page.at(-1)!), WORKFLOWS_NOTE);
  assert.match(WORKFLOWS_NOTE, /not shared.*copy its file into that project's workflows by hand/);
  assert.match(shown, /bad\.ts: it broke/);
  const cards = page.filter((n) => n.attributes.class === "wl-flow");
  assert.deepEqual(cards.map((c) => text(all(c, (n) => n.tag === "h3")[0]!)), ["Build and test", "Quick merge request", "hotfix", "nowhere"]);
  assert.match(text(cards[0]!), /alpha .*beta paused/);
  assert.match(text(cards[1]!), /Shared .*alpha documentation .*beta paused/);
  assert.match(text(cards[1]!), /Leaves out approve, review and update\. Only for tickets labelled documentation\./);
  assert.match(text(cards[2]!), /Custom to alpha .*alpha urgent, p0/);
  assert.match(text(cards[3]!), /not defined/);
  assert.equal(all(cards[3]!, (n) => n.tag === "ol").length, 0);
  // The same step sits in the same column on every card.
  const column = (card: Node, step: string) => all(card, (n) => n.tag === "li" && text(n).includes(step) && n.styles["--wl-col"] !== undefined)[0]?.styles["--wl-col"];
  assert.equal(column(cards[0]!, "verify"), column(cards[1]!, "verify"));
  assert.equal(column(cards[0]!, "verify"), "5");
  assert.equal(all(cards[0]!, (n) => n.tag === "ol")[0]!.styles["--wl-cols"], "8");
  assert.match(text(cards[0]!), /approve replan ×2/);
});

test("an open step stays open when the page is drawn again with changed data", () => {
  const defs = definitions();
  defs.workflows.build = { ...standard, id: "build", title: "Build and test" };
  const first = drawn(workflowList(defs));
  const button = (page: Node[], id: string) => page.flatMap((n) => all(n, (b) => b.tag === "button" && b.attributes.id === id))[0]!;
  const verify = button(first, "wl-build-verify");
  assert.equal(verify.attributes["aria-expanded"], "false");
  Object.assign(globalThis, { document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag) } });
  try {
    verify.listeners.click!.forEach((f) => f());
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
  assert.equal(verify.attributes["aria-expanded"], "true");
  assert.match(first.map(text).join(" "), /done by Conveyor Runs the project's checks on the change\. If they fail, an agent fixes the change and they run again, at most 2 times\./);

  defs.projects.beta!.paused = false;
  defs.projects.gamma = project("gamma", {});
  const again = drawn(workflowList(defs));
  assert.equal(button(again, "wl-build-verify").attributes["aria-expanded"], "true");
  assert.equal(button(again, "wl-build-plan").attributes["aria-expanded"], "false");
  assert.match(again.map(text).join(" "), /Runs the project's checks on the change\./);
  assert.match(again.map(text).join(" "), /gamma/);
});

test("the standard workflow's approve step says it is done by a person only when the plan lists protected files", () => {
  const defs = definitions();
  defs.workflows.build = { ...standard, id: "build", title: "Build and test" };
  const page = drawn(workflowList(defs));
  const approve = page.flatMap((n) => all(n, (b) => b.tag === "button" && b.attributes.id === "wl-build-approve"))[0]!;
  Object.assign(globalThis, { document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag) } });
  try {
    approve.listeners.click!.forEach((f) => f());
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
  assert.match(page.map(text).join(" "), /done by a person when the plan lists protected files Goes on by itself when the plan lists no protected files;/);
});
