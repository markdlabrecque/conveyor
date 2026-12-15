import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp } from "../src/clamp.js";

test("a value above the maximum is cut to it", () => assert.equal(clamp(12, 0, 10), 10));
test("a value inside the range is kept", () => assert.equal(clamp(4, 0, 10), 4));
