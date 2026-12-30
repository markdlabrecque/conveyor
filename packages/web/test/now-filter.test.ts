// Intent: CNV-147 - "The Now page can show the tickets of one project or of all of them. The choice is saved
// in the browser"; "a short note keeps other projects' tickets that need a person from going unnoticed"; "changing
// the filter is not tickets arriving or leaving"; "the Plans page and Plans tab count are unchanged by the filter".
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
// @ts-expect-error The page's own script, served as it is.
import { assignSpots, changes } from "../page/belt.js";
// @ts-expect-error The page's own script, served as it is.
import * as page from "../page/now.js";

type Fake = { tag: string; attributes: { [name: string]: string }; children: (Fake | string)[]; text: string | null; textContent: string; value: string; on: { [type: string]: ((e: object) => void)[] } };
const fake = (tag: string): Fake => {
  const node = {
    tag, attributes: {} as { [name: string]: string }, children: [] as (Fake | string)[], text: null as string | null, value: "",
    setAttribute(name: string, value: string) { node.attributes[name] = value; },
    append(...more: (Fake | string)[]) { node.children.push(...more); },
    on: {} as { [type: string]: ((e: object) => void)[] },
    addEventListener(type: string, fn: (e: object) => void) { (node.on[type] ??= []).push(fn); },
    classList: {
      toggle(cls: string, on: boolean) {
        const set = new Set((node.attributes.class ?? "").split(" ").filter(Boolean));
        if (on) set.add(cls); else set.delete(cls);
        node.attributes.class = [...set].join(" ");
      },
    },
    style: { setProperty() {} },
    get textContent(): string { return node.text ?? node.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""); },
    set textContent(words: string) { node.text = words; node.children = []; },
  };
  return node;
};
const all = (nodes: Fake[]): Fake[] => nodes.flatMap((n) => [n, ...all(n.children.filter((c): c is Fake => typeof c !== "string"))]);
const withClass = (nodes: Fake[], cls: string) => all(nodes).filter((n) => n.attributes.class?.split(" ").includes(cls));
const byTag = (nodes: Fake[], tag: string) => all(nodes).filter((n) => n.tag === tag);
function draw(data: object, options?: object): Fake[] {
  (globalThis as { document?: unknown }).document = { createElement: fake };
  try {
    return page.nowPage(data, options);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
}

const card = (project: string, ticket: string, more: object = {}) => ({
  project, ticket, title: ticket, state: "building", station: 3, step: null, revision: null, since: Date.now() - 60_000, runId: `r-${project}-${ticket}`,
  forge: "github", issueUrl: null, change: null, after: [], holds: 0, ...more,
});
const TICKETS = [
  card("pilot", "P-1"), card("pilot", "P-2", { state: "line", station: 0 }),
  card("zeta", "Z-1", { state: "plan", station: 2 }), card("zeta", "Z-2", { state: "stop", station: 3 }), card("zeta", "Z-3"),
  card("alpha", "A-1", { state: "pr", station: 6 }),
];
const data = (tickets: object[] = TICKETS, lastMerged: object | null = null) => ({ tickets, usual: [null, null, null, 120_000, null, null, null], lastMerged });
const keys = (nodes: Fake[]) => withClass(nodes, "token").map((n) => n.attributes["data-key"]);
const counts = (nodes: Fake[]) => withClass(nodes, "station").map((s) => byTag([s], "em")[0]?.textContent ?? "");
const text = (nodes: Fake[], cls: string) => withClass(nodes, cls).map((n) => n.textContent);

test("one project shows only its cards, counts and lead; All projects shows everything", () => {
  const one = draw(data(), { project: "pilot" });
  assert.deepEqual(keys(one).sort(), ["pilot-P-1", "pilot-P-2"]);
  assert.deepEqual(counts(one), ["1", "", "", "1", "", "", ""]);
  assert.match(text(one, "lead")[0]!, /^2 tickets\. The orange stops are yours/);
  assert.equal(byTag(one, "h2")[0]!.textContent, "Tickets in progress in Pilot");
  assert.ok(byTag(one, "span").some((s) => s.textContent === "usually 2 min"), "the usual times stay");

  for (const everything of [draw(data()), draw(data(), { project: "" })]) {
    assert.equal(keys(everything).length, 6);
    assert.deepEqual(counts(everything), ["1", "", "1", "3", "", "", "1"]);
    assert.match(text(everything, "lead")[0]!, /^6 tickets in 3 projects\./);
    assert.equal(byTag(everything, "h2")[0]!.textContent, "Tickets in progress across all projects");
    assert.deepEqual(text(everything, "now-note"), []);
  }
});

test("the dropdown has All projects first, then the projects alphabetically with a saved one that has no tickets", () => {
  const options = (nodes: Fake[]) => byTag(nodes, "option").map((o) => [o.attributes.value, o.textContent]);
  assert.deepEqual(options(draw(data())), [["", "All projects"], ["alpha", "Alpha"], ["pilot", "Pilot"], ["zeta", "Zeta"]]);
  const saved = draw(data(), { project: "mid" });
  assert.deepEqual(options(saved).map(([v]) => v), ["", "alpha", "mid", "pilot", "zeta"]);
  const select = byTag(saved, "select")[0]!;
  assert.equal(select.attributes.id, "now-project");
  assert.equal(select.value, "mid");
  assert.equal(withClass(saved, "now-head")[0]!.children.at(-1), select);

  const picked: string[] = [];
  const nodes = draw(data(), { project: "", onPick: (p: string) => picked.push(p) });
  const choose = byTag(nodes, "select")[0]!;
  choose.value = "zeta";
  choose.on.change!.forEach((fn) => fn({}));
  assert.deepEqual(picked, ["zeta"]);
});

test("a saved project with no tickets says so, keeps the dropdown, and names only its own merged ticket", () => {
  const theirs = { project: "pilot", ticket: "P-0", at: Date.now() - 120_000 };
  const empty = draw(data(TICKETS, theirs), { project: "mid" });
  assert.deepEqual(text(empty, "nothing"), ["Nothing is in progress in Mid"]);
  assert.equal(byTag(empty, "select").length, 1);
  assert.doesNotMatch(text(empty, "lead")[0]!, /merged/);
  assert.equal(keys(empty).length, 0);
  const ours = draw(data(TICKETS, { ...theirs, project: "mid" }), { project: "mid" });
  assert.match(text(ours, "lead")[0]!, /^The last ticket, Mid P-0, was merged 2 min ago\./);
  assert.deepEqual(text(draw(data([], null)), "nothing"), ["Nothing is in progress"]);
});

test("the note counts exactly the hidden tickets that need a person", () => {
  const states = ["plan", "question", "protected", "conflict", "checks", "pr", "stop", "building", "line", "approved", "blocked", "held", "paused", "reviewing"];
  const tickets = [card("pilot", "P-1", { state: "plan" }), ...states.map((state, i) => card("other", `O-${i}`, { state }))];
  assert.equal(page.othersNeedingYou(tickets, "pilot"), 7);
  assert.deepEqual(text(draw(data(tickets), { project: "pilot" }), "now-note"), ["7 tickets in other projects need you"]);
  assert.deepEqual(text(draw(data(), { project: "pilot" }), "now-note"), ["3 tickets in other projects need you"]);
  assert.deepEqual(text(draw(data(), { project: "zeta" }), "now-note"), ["1 ticket in other projects needs you"]);
  assert.deepEqual(text(draw(data([card("pilot", "P-1"), card("other", "O-1")]), { project: "pilot" }), "now-note"), []);
  assert.deepEqual(text(draw(data()), "now-note"), []);
  assert.equal(page.hiddenNote(0), null);
});

test("a card keeps its hidden After chips and holds count, and a chain lights shown cards through a hidden ticket", () => {
  const link = (project: string, ticket: string) => [{ project, ticket, state: "waiting" }];
  const tickets = [
    card("pilot", "A", { holds: 1 }), card("other", "H", { after: link("pilot", "A"), holds: 1 }),
    card("pilot", "C", { after: link("other", "H") }), card("pilot", "D"),
  ];
  const nodes = draw(data(tickets), { project: "pilot" });
  assert.deepEqual(text(nodes, "chip"), ["H · waiting"]);
  assert.deepEqual(text(nodes, "holds"), ["1 ticket waits on this"]);
  const cards = Object.fromEntries(withClass(nodes, "token").map((n) => [n.attributes["data-key"], n]));
  cards["pilot-C"]!.on.mouseenter!.forEach((fn) => fn({}));
  const mark = (k: string) => ["lit", "dim"].filter((c) => cards[k]!.attributes.class!.split(" ").includes(c)).join("");
  assert.deepEqual(["pilot-A", "pilot-C", "pilot-D"].map(mark), ["lit", "lit", "dim"]);
  cards["pilot-C"]!.on.mouseleave!.forEach((fn) => fn({}));
});

test("the choice round-trips through storage, and storage that fails gives all projects", () => {
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  assert.equal(page.savedProject(storage), "");
  page.saveProject(storage, "pilot");
  assert.equal(map.get(page.NOW_PROJECT_KEY), "pilot");
  assert.equal(page.savedProject(storage), "pilot");
  page.saveProject(storage, "");
  assert.equal(page.savedProject(storage), "");
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
  assert.equal(page.savedProject(broken), "");
  assert.doesNotThrow(() => page.saveProject(broken, "pilot"));
  assert.equal(page.savedProject(null), "");
});

test("a filter change leaves the belt nothing to enter, leave or merge on its next read", () => {
  let held = assignSpots(new Map(), TICKETS);
  for (const project of ["pilot", "zeta", "", "mid", "alpha"]) {
    const shown = page.shownTickets(TICKETS, project);
    // What the quiet mount keeps, then the next timed advance on the same read.
    held = assignSpots(held, shown);
    assert.deepEqual(changes(held, shown, { project: "pilot", ticket: "P-1", at: 0 }), []);
  }
});

test("the Plans tab and page still count every project's plans", () => {
  const tickets = [card("pilot", "P-1", { state: "plan", plan: { id: "a", summary: "", steps: [], files: [], risks: [] } }),
    card("zeta", "Z-1", { state: "plan", plan: { id: "b", summary: "", steps: [], files: [], risks: [] } })];
  assert.deepEqual(page.plansTab(tickets), { hidden: false, text: "Plans (2)" });
  (globalThis as { document?: unknown }).document = { createElement: fake };
  try {
    assert.equal(withClass(page.plansPage({ tickets }), "token").length, 2);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});

test("the page wires the filter: Plans unfiltered, the dropdown exempt from the focus guard, a quiet mount", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(app, /showPlans\(data\.tickets\)/);
  assert.match(app, /document\.activeElement\.id !== "now-project"/);
  assert.match(app, /mount\([^;]*\{ quiet: filter \}\)/);
  assert.match(app, /advance\(shownNow\)/);
  assert.match(app, /const moving = page === "now" && shown === hash && !filter;/);
  const belt = readFileSync(new URL("../page/belt.js", import.meta.url), "utf8");
  assert.match(belt, /if \(!quiet && returning !== undefined/);
});

test("whichever refresh first draws a changed project is quiet, timed or not", () => {
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(app, /const filter = picked === "filter" \|\| \(page === "now" && shown === hash && drawnProject !== project\);/);
  assert.match(app, /drawnProject = page === "now" \? project : null;/);
});
