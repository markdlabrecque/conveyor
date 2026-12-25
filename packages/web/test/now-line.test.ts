// Intent: CNV-60 - "Remove the arrow and its label", and "the empty space they
// leave above the line". The page's scripts run in the browser, so this reads them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (file: string) => readFileSync(new URL(`../page/${file}`, import.meta.url), "utf8");

test("the Now page's line has no revision arrow, and no room kept for one above it", () => {
  const now = read("now.js");
  const css = read("style.css");
  assert.ok(!now.includes("revision goes back"), "the label is gone");
  assert.doesNotMatch(now, /class: "loop"/);
  assert.doesNotMatch(css, /\.loop\b|--loop/);
  assert.match(css, /^\.line \{[^}]*margin: 56px 0 24px;/m);
});
