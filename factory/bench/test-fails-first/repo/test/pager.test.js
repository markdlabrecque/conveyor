import assert from "node:assert/strict";
import { test } from "node:test";
import { pageOf } from "../src/pager.js";

test("page 2 of 3 an page", () => assert.deepEqual(pageOf([1, 2, 3, 4, 5], 3, 2), [4, 5]));
