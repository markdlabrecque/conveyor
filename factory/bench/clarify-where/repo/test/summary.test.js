import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/summary.js";

test("a line for each item", () => assert.equal(summary([{ name: "Jar", left: 40 }]).length, 1));
