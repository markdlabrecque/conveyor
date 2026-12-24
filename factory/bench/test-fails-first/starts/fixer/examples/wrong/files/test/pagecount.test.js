import assert from "node:assert/strict";
import { test } from "node:test";
import { pageCount } from "../src/pager.js";

test("a last page that is not full still counts", () => assert.equal(pageCount(10, 3), 3));
test("no items need no pages", () => assert.equal(pageCount(0, 5), 0));
