import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "../src/text.js";

test("words are lower-cased and joined by one hyphen", () => assert.equal(slugify("The River Bend"), "the-river-bend"));
test("a run of other characters is one hyphen", () => assert.equal(slugify("Rock & Roll -- live!"), "rock-roll-live"));
test("no hyphen at either end", () => assert.equal(slugify("  --Hello, World!--  "), "hello-world"));
test("digits stay", () => assert.equal(slugify("Top 10 of 2026"), "top-10-of-2026"));
