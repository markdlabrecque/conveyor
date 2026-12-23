// Intent: the first part of renaming Foundry to Conveyor - "Foundry's code accepts the name Conveyor beside
// Foundry everywhere a name is stored or read outside the code, while it still writes the old name", for what the
// web page and the desktop app's screens keep in the browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error The page's own script, served as it is.
import { recalled, remember } from "../page/scroll.js";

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
