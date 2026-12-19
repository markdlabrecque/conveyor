import assert from "node:assert/strict";
import { test } from "node:test";
import { median } from "../src/stats.js";

test("the middle of an odd count", () => assert.equal(median([5, 1, 3]), 3));
test("the middle of an even count is the mean of the two", () => assert.equal(median([4, 1, 3, 2]), 2.5));
