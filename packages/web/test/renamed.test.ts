// Intent: the first part of renaming Foundry to Conveyor - "Foundry's code accepts the name Conveyor beside
// Foundry everywhere a name is stored or read outside the code, while it still writes the old name", for what the
// web page and the desktop app's screens keep in the browser, and for the older ids of projects the page shows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error The page's own script, served as it is.
import { recalled, remember } from "../page/scroll.js";
// @ts-expect-error The page's own script, served as it is.
import { pieces } from "../page/answer.js";
import type { Definitions } from "@foundry/kernel";
import { workflowList } from "../src/workflows.ts";

const storage = (saved: { [key: string]: string }) => {
  const items = new Map(Object.entries(saved));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

test("the mode a person chose shows from the first paint under either key", () => {
  for (const file of ["../page/theme.js", "../../../desktop/ui/theme.js"]) {
    const script = readFileSync(new URL(file, import.meta.url), "utf8");
    const shown = (saved: { [key: string]: string }) => {
      const dataset: { theme?: string } = {};
      runInNewContext(script, { localStorage: storage(saved), document: { documentElement: { dataset } }, matchMedia: () => ({ matches: false }) });
      return dataset.theme;
    };
    assert.equal(shown({ "conveyor-theme": "dark" }), "dark", file);
    assert.equal(shown({ "foundry-theme": "dark" }), "dark", file);
    // Both set: the new name's is the newer choice.
    assert.equal(shown({ "foundry-theme": "dark", "conveyor-theme": "light" }), "light", file);
  }
});

test("the page's saved place is read under either key, and a save leaves no newer one behind to outrank it", () => {
  const s = storage({ "conveyor-scroll": '{"hash":"#/plans","y":750}' });
  assert.equal(recalled(s, "#/plans"), 750);
  remember(s, "#/plans", 120);
  assert.equal(recalled(s, "#/plans"), 120);
  assert.deepEqual([...s.items.keys()], ["foundry-scroll"]);
});

test("the Workflows page shows a project the workflow its folder under the older id holds", () => {
  const flow = (title: string) => ({ id: "careful", title, steps: {} });
  const { projects } = workflowList({
    projects: { conveyor: { id: "conveyor", workflow: "careful" } },
    workflows: { careful: flow("Careful") },
    projectWorkflows: { foundry: { careful: flow("Careful, this repository's own") } },
    loadErrors: [],
  } as unknown as Definitions);
  assert.deepEqual(projects[0]!.workflows.map((w) => [w.title, w.source]), [["Careful, this repository's own", "custom"]]);
});

test("a ticket with runs under both ids of its project is still linked to its newest run", () => {
  const runs = [{ runId: "r-2", ticket: "CR-1", project: "conveyor" }, { runId: "r-1", ticket: "CR-1", project: "foundry" }];
  assert.deepEqual(pieces("See CR-1", runs), [{ text: "See " }, { text: "CR-1", href: "#/runs/r-2" }]);
});
