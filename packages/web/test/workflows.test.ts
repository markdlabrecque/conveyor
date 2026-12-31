// Intent: CNV-13 - "A workflows tab in the desktop app to see the available workflows for each project";
// "Per project: name, slug, default marker, which labels pick it"; "UI notes custom workflows are per project".
// CNV-69 - "Show each workflow as a line of steps": one card per workflow, its steps from the loaded definitions, who does
// each, how often a failure sends it back, which projects use it; an open step stays open when the page refreshes itself.
// CNV-82 - "Show what each workflow does, with a flow chart": a summary from the steps, a page per workflow with "Main line"
// and "Full state machine" views, no box overlapping another and no arrow through a box; shared workflows name no project.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { loadDefinitions, type Definitions, type Project, type Workflow } from "@conveyor/kernel";
import { lineChart, lineStops, serveView, workflowList, type WorkflowList } from "@conveyor/web";
import { sandbox } from "../../kernel/test/support.ts";
// @ts-expect-error The page's own script, served as it is.
import { columns, explain, summary, WORKFLOWS_NOTE, workflowsPage } from "../page/workflows.js";
// @ts-expect-error The page's own script, served as it is.
import { edgeLabel, geometry } from "../page/flowchart.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
// The shipped workflows are YAML, so they come from the repository's loaded definitions.
const { definitions: shipped } = await loadDefinitions(ROOT, { dirty: true });
const browser = shipped.workflows["ticket-to-merge-request-browser"]!;
const standard = shipped.workflows["ticket-to-merge-request"]!;
const careful = shipped.workflows["careful-development"]!;
const quick = shipped.workflows["quick-merge-request"]!;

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
  assert.ok(data.lines.every((l: { chart: { nodes: { id: string }[] } }) => l.chart.nodes.some((n) => n.id === "start")));
  assert.equal((await get("/workflows.js")).status, 200);
  assert.equal((await get("/flowchart.js")).status, 200);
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
  listeners: { [type: string]: ((event?: unknown) => void)[] };
  setAttribute(name: string, value: string): void; getAttribute(name: string): string | undefined; append(...c: (Node | string)[]): void;
  replaceChildren(...c: (Node | string)[]): void;
  remove(): void; addEventListener(type: string, listener: (event?: unknown) => void): void; style: { setProperty(name: string, value: string): void };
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
    replaceChildren: (...c) => {
      for (const child of node.children) if (typeof child !== "string") delete child.parent;
      node.children = [];
      node.append(...c);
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
const drawn = (data: WorkflowList, key?: string) => {
  Object.assign(globalThis, { document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag) } });
  try {
    return workflowsPage(data, key) as Node[];
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
};

test("the page has a Workflows tab, and draws a card per workflow, a project only on a custom one, and the note that custom workflows are not shared", () => {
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
  // Shared workflows used by both projects name neither, nor whether one is paused or which labels pick it there.
  for (const shared of cards.slice(0, 2)) {
    assert.doesNotMatch(text(shared), /alpha|beta|paused/);
    assert.equal(all(shared, (n) => n.attributes.class === "wl-riders").length, 0);
  }
  assert.match(text(cards[1]!), /Shared .*Leaves out approve, review and update\. Only for tickets labelled documentation\./);
  assert.match(text(cards[2]!), /Custom to alpha .*alpha urgent, p0/);
  assert.equal(all(cards[2]!, (n) => n.attributes.class === "wl-riders").length, 1);
  // A missing workflow names its project, so that it can be found and mended.
  assert.match(text(cards[3]!), /beta paused bug .*not defined/);
  assert.equal(shown.match(/hotfix/g)?.length, 2, "the custom workflow is listed once: its title and its slug");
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
  defs.workflows.build.title = "Build, test and ship";
  const again = drawn(workflowList(defs));
  assert.equal(button(again, "wl-build-verify").attributes["aria-expanded"], "true");
  assert.equal(button(again, "wl-build-plan").attributes["aria-expanded"], "false");
  assert.match(again.map(text).join(" "), /Runs the project's checks on the change\./);
  assert.match(again.map(text).join(" "), /Build, test and ship/);
  assert.doesNotMatch(again.map(text).join(" "), /gamma/);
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

test("the full chart has start, delivered, every repair step and the moves between them, each node in its own cell", () => {
  const { nodes, edges } = lineChart(standard);
  const ids = nodes.map((n) => n.id);
  for (const id of ["start", "delivered", "fix", "replan", "clarify", "refine", "protect", "rework", "mend", "rereview"]) assert.ok(ids.includes(id), id);
  assert.deepEqual(nodes[0], { id: "start", who: "start", col: 0, row: 0 });
  assert.equal(nodes.at(-1)!.who, "delivered");
  assert.equal(nodes.at(-1)!.row, Math.max(...nodes.map((n) => n.row)));
  assert.deepEqual(edges.find((e) => e.from === "verify" && e.to === "fix"), { from: "verify", to: "fix", why: "fails", max: 2, person: true });
  assert.ok(edges.some((e) => e.from === "start" && e.to === "baseline") && edges.some((e) => e.from === "deliver" && e.to === "delivered"));
  assert.equal(new Set(nodes.map((n) => `${n.col},${n.row}`)).size, nodes.length);
  assert.deepEqual(nodes.filter((n) => ["approve", "implement", "verify"].includes(n.id)).map((n) => n.who), ["person", "agent", "machine"]);
  assert.deepEqual(lineChart({ type: "workflow", id: "bare", steps: {} } as unknown as Workflow), { nodes: [], edges: [] });
  const stopped = lineChart(flow("s", { steps: { plan: { kind: "agent" } }, flow: ["plan", { stop: "needs_person" }] }));
  assert.deepEqual(stopped.nodes.find((n) => n.id === "stop:1"), { id: "stop:1", who: "needs_person", col: 0, row: 2, label: "needs_person" });
});

test("each workflow's summary is worked out from its steps", () => {
  const checks = "the project's checks";
  const tail = "a second agent's review and a merge of the newest target branch.";
  assert.equal(summary(lineStops(standard)), `A person approves the plan only when it lists protected files. Before delivery: ${checks}, ${tail}`);
  assert.equal(summary(lineStops(careful)), `A person approves the plan before anything is built. Before delivery: ${checks}, ${tail}`);
  assert.equal(summary(lineStops(browser)), "A person approves the plan before anything is built. Before delivery: "
    + `${checks}, pictures of the app in a browser, browser tests of the ticket's points, ${tail}`);
  assert.equal(summary(lineStops(quick)), `Builds without anyone approving the plan. Before delivery: ${checks}. No second agent reviews it.`);
  assert.equal(summary(lineStops(lint())), "Builds without anyone approving the plan. No second agent reviews it. Also runs: lint.");
});

test("arrow words follow the move", () => {
  assert.equal(edgeLabel({ why: "next", arm: { on: "plan.needs_input", value: "true" } }), "has a question");
  assert.equal(edgeLabel({ why: "next", arm: { on: "plan.needs_input", value: "false" } }), "no question");
  assert.equal(edgeLabel({ why: "next", arm: { on: "browse.outcome" } }), "else");
  assert.equal(edgeLabel({ why: "fails", max: 2 }), "fails ×2");
  assert.equal(edgeLabel({ why: "notYet" }), "not yet");
  assert.deepEqual(["asks", "approved", "nothingNew", "afterFix", "next"].map((why) => edgeLabel({ why })), ["protected file", "allowed", "nothing new", "after a fix", ""]);
});

const withStandard = () => {
  const defs = definitions();
  defs.workflows.build = { ...standard, id: "build", title: "Build and test" };
  defs.projectWorkflows.alpha!.hotfix = { ...quick, id: "hotfix" };
  return defs;
};
const press = (node: Node, type = "click", event?: unknown) => {
  Object.assign(globalThis, { document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag) } });
  try {
    node.listeners[type]!.forEach((f) => f(event));
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
};
const find = (page: Node[], keep: (n: Node) => boolean) => page.flatMap((n) => all(n, keep));

test("every card links to its workflow's own page, a custom one under its project", () => {
  const page = drawn(workflowList(withStandard()));
  const links = (card: Node) => all(card, (n) => n.tag === "a").map((a) => [a.attributes.href, text(a)]);
  const cards = page.filter((n) => n.attributes.class === "wl-flow");
  assert.deepEqual(links(cards[0]!), [["#/workflows/build", "Build and test"], ["#/workflows/build", "Flow chart →"]]);
  assert.deepEqual(links(cards.find((c) => text(c).includes("Custom to alpha"))!).map(([href]) => href), ["#/workflows/alpha/hotfix", "#/workflows/alpha/hotfix"]);
  assert.match(text(cards[0]!), /A person approves the plan only when it lists protected files\./);
  assert.equal(text(page[1]!), "The lines tickets go down. Choose a step to see what it does.");
});

test("a workflow's page opens on the main line; the toggle shows the full state machine; the view and chosen box survive a redraw", () => {
  const defs = withStandard();
  const page = drawn(workflowList(defs), "build");
  const shown = () => page.map(text).join(" ");
  assert.match(shown(), /← All workflows .*Build and test .*Shared .*A person approves the plan only when/);
  assert.doesNotMatch(shown(), /alpha|beta/);
  const toggle = () => find(page, (n) => n.tag === "button").map((b) => [text(b), b.attributes["aria-pressed"]]);
  assert.deepEqual(toggle(), [["Main line", "true"], ["Full state machine", "false"]]);
  assert.doesNotMatch(shown(), /delivered|needs a person|recheck/);
  assert.match(shown(), /replan ×2/);
  assert.equal(find(page, (n) => n.attributes.class === "wl-chart scroll").length, 1);

  press(find(page, (n) => n.tag === "button" && text(n) === "Full state machine")[0]!);
  assert.deepEqual(toggle(), [["Main line", "false"], ["Full state machine", "true"]]);
  assert.match(shown(), /start .*delivered/);
  assert.match(shown(), /needs a person/);
  assert.match(shown(), /fails ×2/);

  const box = (p: Node[], id: string) => find(p, (n) => n.attributes.id === `wl-chart-build-${id}`)[0]!;
  assert.equal(box(page, "verify").attributes.role, "button");
  assert.equal(box(page, "verify").attributes.tabindex, "0");
  let prevented = false;
  press(box(page, "verify"), "keydown", { key: "Enter", preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.equal(box(page, "verify").attributes["aria-pressed"], "true");
  assert.match(shown(), /verify done by Conveyor Runs the project's checks on the change\./);
  assert.match(shown(), /Goes to fix \(fails ×2\); to protect \(protected file\); to review\./);
  assert.match(shown(), /a person is needed/);

  defs.workflows.build.title = "Build, test and ship";
  const again = drawn(workflowList(defs), "build");
  assert.match(again.map(text).join(" "), /Build, test and ship .*Goes to fix \(fails ×2\)/);
  assert.equal(find(again, (n) => n.tag === "button" && text(n) === "Full state machine")[0]!.attributes["aria-pressed"], "true");
  assert.equal(box(again, "verify").attributes["aria-pressed"], "true");
  // The same box again lets it go.
  press(box(again, "verify"));
  assert.match(again.map(text).join(" "), /Choose a box to see what that step does\./);
});

test("a custom workflow's page names its project; an unknown key and a missing workflow say so", () => {
  const defs = withStandard();
  defs.projects.beta!.labels = { bug: "nowhere" };
  const custom = drawn(workflowList(defs), "alpha/hotfix").map(text).join(" ");
  assert.match(custom, /Custom to alpha .*alpha urgent, p0 .*Builds without anyone approving the plan\./);
  const unknown = drawn(workflowList(defs), "elsewhere").map(text).join(" ");
  assert.match(unknown, /← All workflows .*No such workflow\./);
  const missing = drawn(workflowList(defs), "nowhere");
  assert.match(missing.map(text).join(" "), /beta paused bug not defined/);
  assert.equal(find(missing, (n) => n.tag === "svg").length, 0);
});

test("in both views of every shipped workflow no box overlaps another and no arrow runs through a box", () => {
  type Box = { id: string; x: number; y: number; w: number; h: number };
  type Arrow = { from: string; to: string; points: [number, number][] };
  const inside = (b: Box, x: number, y: number) => x > b.x + 0.5 && x < b.x + b.w - 0.5 && y > b.y + 0.5 && y < b.y + b.h - 0.5;
  for (const [id, workflow] of Object.entries(shipped.workflows)) {
    const line = { stops: lineStops(workflow), chart: lineChart(workflow) };
    for (const view of ["main", "full"]) {
      const g = geometry(line, view) as { width: number; height: number; boxes: Box[]; arrows: Arrow[] };
      assert.equal(g.boxes.length, view === "full" ? line.chart.nodes.length : line.stops.length);
      for (const [i, a] of g.boxes.entries()) {
        for (const b of g.boxes.slice(i + 1)) {
          assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${id} ${view}: ${a.id} overlaps ${b.id}`);
        }
        assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= g.width && a.y + a.h <= g.height, `${id} ${view}: ${a.id} is outside the chart`);
      }
      assert.equal(g.arrows.length, view === "full" ? line.chart.edges.length : line.stops.length - 1 + line.stops.filter((s) => s.back).length);
      for (const arrow of g.arrows) {
        arrow.points.slice(1).forEach(([x2, y2], i) => {
          const [x1, y1] = arrow.points[i]!;
          for (let t = 0; t <= 1; t += 1 / Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1)))) {
            const [x, y] = [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
            const hit = g.boxes.find((b) => inside(b, x, y));
            assert.equal(hit, undefined, `${id} ${view}: the arrow ${arrow.from}→${arrow.to} runs through ${hit?.id}`);
            assert.ok(x >= 0 && x <= g.width && y >= 0 && y <= g.height, `${id} ${view}: the arrow ${arrow.from}→${arrow.to} leaves the chart`);
          }
        });
      }
    }
  }
});

// Intent: CNV-130 - the web step graph draws a site project's pre-flight check as a step Conveyor runs.
test("a preflight step is drawn as a machine stop", () => {
  const site = flow("site", { steps: { preflight: { kind: "preflight" }, implement: { kind: "agent" } }, flow: ["preflight", "implement"] });
  assert.deepEqual(lineStops(site).map((s) => [s.id, s.who]), [["preflight", "machine"], ["implement", "agent"]]);
});

// Intent: CNV-133 - a site workflow's before and after captures are drawn as capture stops, each with its own sentence.
test("capture steps are drawn as capture stops that say what they photograph and compare", () => {
  const site = flow("site", {
    steps: { load: { kind: "site" }, before: { kind: "capture" }, implement: { kind: "agent" }, after: { kind: "capture", compare: "before" } },
    flow: ["load", "before", "implement", "after"],
  });
  const stops = lineStops(site);
  assert.deepEqual(stops.map((s) => [s.id, s.who, s.capture]), [["load", "machine", undefined], ["before", "machine", {}], ["implement", "agent", undefined], ["after", "machine", { compare: "before" }]]);
  assert.deepEqual(explain(stops[1]!), { does: "Photographs every listed page of the site.", ifs: ["If a page does not load, a person is needed."] });
  assert.deepEqual(explain(stops[3]!), { does: "Photographs every listed page again and names the pages that differ from before.", ifs: [] });
});
