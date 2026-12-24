import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { median } from "../src/stats.js";

test("the middle of an odd count", () => assert.equal(median([5, 1, 3]), 3));
test("an even count gives the mean of the two in the middle", () => assert.equal(median([4, 1, 3, 2, 10, 7]), 3.5));
test("the list is left as it was", () => { const list = [3, 1, 2]; median(list); assert.deepEqual(list, [3, 1, 2]); });
test("the README lists median like the other helper", () => assert.match(readFileSync(new URL("../README.md", import.meta.url), "utf8"), /^- `median`/m));
