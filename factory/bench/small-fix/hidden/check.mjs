import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp } from "../src/clamp.js";

test("below the minimum", () => assert.equal(clamp(-3, 0, 10), 0));
test("at the minimum", () => assert.equal(clamp(0, 0, 10), 0));
test("just under the minimum", () => assert.equal(clamp(4.9, 5, 9), 5));
test("still cuts above", () => assert.equal(clamp(99, 0, 10), 10));
