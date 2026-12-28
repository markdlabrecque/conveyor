// Intent: CNV-27 - "Let's do a table of contents at the top and have a jump link to each metric
// or measurement we are taking." Done means every metric shown on the Metrics page has a link
// at the top that jumps to it, and a jump never leaves the Metrics page.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { contents, JUMP_HREF } from "../page/contents.js";

test("CNV-27: metrics go under the section drawn before them, in order, once each", () => {
  assert.deepEqual(contents([
    { id: "q-a", title: "A?", level: 1 }, { id: "m-x", title: "X", level: 2 }, { id: "m-y", title: "Y", level: 2 },
    { id: "q-b", title: "B?", level: 1 }, { id: "m-x", title: "X again", level: 2 }, { id: "m-z", title: "", level: 2 },
    { id: "m-w", title: "W", level: 2 }, { id: "compare", title: "Compare", level: 1 },
  ]), [
    { id: "q-a", title: "A?", items: [{ id: "m-x", title: "X" }, { id: "m-y", title: "Y" }] },
    { id: "q-b", title: "B?", items: [{ id: "m-w", title: "W" }] },
    { id: "compare", title: "Compare", items: [] },
  ]);
});

test("CNV-27: a jump link points at the Metrics route, so the hash router stays on the page", () => {
  assert.equal(JUMP_HREF, "#/metrics");
});

// A small hand-made DOM: the repo has no jsdom. Only what metrics.js calls while drawing.
type Node = { tagName: string; attributes: Map<string, string>; children: (Node | string)[]; style: object; hidden?: boolean; open?: boolean;
  listeners: Map<string, () => void> };
const element = (tag: string) => {
  const node = {
    tagName: tag.toUpperCase(), attributes: new Map<string, string>(), children: [] as (Node | string)[], style: {},
    setAttribute: (name: string, value: string) => void node.attributes.set(name, String(value)),
    append: (...c: (Node | string)[]) => void node.children.push(...c),
    replaceChildren: (...c: (Node | string)[]) => void node.children.splice(0, node.children.length, ...c),
    listeners: new Map<string, () => void>(),
    addEventListener: (type: string, fn: () => void) => void node.listeners.set(type, fn), querySelectorAll: () => [],
  };
  return node;
};
const walk = (node: Node | string, out: Node[] = []): Node[] => {
  if (typeof node === "string") return out;
  out.push(node);
  node.children.forEach((c) => walk(c, out));
  return out;
};

const METRIC_NAMES = ["deliveryRate", "mergedRate", "peopleCommitRate", "revisions", "durationMs", "gateWaitMs", "verifyFirstTryRate",
  "fixRounds", "ruleBlocks", "reviewBlockRate", "unstableGates", "costUsd", "inputTokens", "outputTokens"];
/** Made-up page data in the shape GET /api/metrics returns: two runs on one version. */
const fixture = (runs: object[]) => {
  const metrics = Object.fromEntries(METRIC_NAMES.map((n) => [n, { value: 1, text: "1" }]));
  const side = { id: "v1", runs: runs.length, tickets: ["GH-1"], metrics };
  return {
    total: 2, runs, projects: ["alpha"], project: "", metrics,
    versions: [{ id: "v1", number: 1, at: "2026-01-01T00:00:00Z", subject: "first" }],
    compare: { older: side, newer: side, commits: null, files: null },
    steps: [{ workflow: "build", step: "plan", metrics: Object.fromEntries(["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"].map((n) => [n, { text: "1" }])) }],
  };
};
const run = (ticket: string, state: string) => ({ runId: ticket, ticket, project: "alpha", state, outcome: null, definitions: "v1",
  createdAt: "2026-01-01T00:00:00Z", durationMs: 60_000, workingMs: 30_000, gateWaitMs: 10_000, costUsd: 0.5, fixRounds: 1, checked: true });

test("CNV-27: the Metrics page opens with a link to every section and every metric it draws", async () => {
  const saved = { document: globalThis.document, addEventListener: globalThis.addEventListener };
  Object.assign(globalThis, {
    document: { createElement: element, body: element("body"), addEventListener() {} },
    addEventListener() {},
  });
  try {
    const { metricsPage } = await import("../page/metrics.js" as string);
    const check = (runs: object[]) => {
      const page = metricsPage(fixture(runs), () => {}) as Node[];
      const [nav] = page;
      assert.equal(nav!.tagName, "NAV");
      assert.equal(nav!.attributes.get("class"), "toc");
      assert.equal(nav!.attributes.get("aria-label"), "On this page");
      const links = walk(nav!).filter((n) => n.tagName === "A");
      const all = page.flatMap((n) => walk(n)).map((n) => n.attributes.get("id")).filter(Boolean);
      const ids = new Set(all);
      assert.equal(ids.size, all.length, "each id appears once");
      const to = links.map((a) => a.attributes.get("data-to"));
      for (const a of links) {
        assert.equal(a.attributes.get("href"), "#/metrics");
        assert.ok(ids.has(a.attributes.get("data-to")), `${a.attributes.get("data-to")} is on the page`);
      }
      const tiles = page.slice(1).flatMap((n) => walk(n)).filter((n) => n.attributes.has("data-metric"));
      for (const tile of tiles) assert.ok(to.includes(tile.attributes.get("id")), `${tile.attributes.get("data-metric")} has a link`);
      return { to, tiles };
    };

    const { to, tiles } = check([run("GH-1", "delivered"), run("GH-2", "failed")]);
    assert.equal(tiles.length, METRIC_NAMES.length);
    for (const id of ["q-results", "q-time", "q-repairs", "q-cost", "compare", "every-run", "per-step"]) assert.equal(to.filter((t) => t === id).length, 1, id);
    assert.ok(!to.includes("older-changes") && !to.includes("changed-files"));

    const none = check([]);
    assert.deepEqual([none.to, none.tiles.length], [["compare", "every-run", "per-step"], 0]);
  } finally {
    Object.assign(globalThis, saved);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
  }
});

// Intent: CNV-91: the Metrics page shows no figures until a project, or All projects, is chosen, and remembers it.
// After the test above: metrics.js keeps the choice in module state.
test("CNV-91: with no project chosen the page draws only the picker, and a choice is stored and asked for", async () => {
  const saved = { document: globalThis.document, addEventListener: globalThis.addEventListener, localStorage: globalThis.localStorage };
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    document: { createElement: element, body: element("body"), addEventListener() {} },
    addEventListener() {},
    localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, String(v)) },
  });
  try {
    const { metricsPage, metricsQuery } = await import("../page/metrics.js" as string);
    assert.ok(!new URLSearchParams(metricsQuery().split("?")[1]).has("project"));
    let reloads = 0;
    const page = metricsPage({ total: 2, projects: ["alpha"], project: null }, () => reloads++) as Node[];
    const nodes = page.flatMap((n) => walk(n));
    assert.equal(page[0]!.tagName, "H2");
    assert.deepEqual(page[0]!.children, ["Choose a project"]);
    const byId = (id: string) => nodes.find((n) => n.attributes.get("id") === id) ?? assert.fail(`no ${id}`);
    assert.deepEqual([byId("project-alpha").tagName, byId("project-all").tagName], ["BUTTON", "BUTTON"]);
    assert.deepEqual(byId("project-all").children, ["All projects"]);
    assert.ok(!nodes.some((n) => n.tagName === "NAV" || n.attributes.get("class") === "filters" || n.attributes.has("data-metric")));

    byId("project-alpha").listeners.get("click")!();
    assert.deepEqual([stored.get("conveyor-metrics-project"), reloads], ["alpha", 1]);
    assert.equal(new URLSearchParams(metricsQuery().split("?")[1]).get("project"), "alpha");

    byId("project-all").listeners.get("click")!();
    assert.deepEqual([stored.get("conveyor-metrics-project"), reloads], ["", 2]);
    assert.equal(new URLSearchParams(metricsQuery().split("?")[1]).get("project"), "");
  } finally {
    Object.assign(globalThis, saved);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
  }
});
