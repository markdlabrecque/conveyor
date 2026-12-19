import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/summary.js";

test("an item with 5 or fewer left is marked", () => assert.ok(summary([{ name: "Tea", left: 3 }]).some((line) => line.includes("Low stock: Tea (3 left)"))));
test("the limit is 5 itself", () => assert.ok(summary([{ name: "Gum", left: 5 }]).some((line) => line.includes("Low stock: Gum (5 left)"))));
test("an item with more is not marked", () => assert.equal(summary([{ name: "Jar", left: 6 }]).some((line) => line.includes("Low stock")), false));
