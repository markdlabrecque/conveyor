import assert from "node:assert/strict";
import { test } from "node:test";
import { pageCount } from "../src/pager.js";

test("a full last page is counted once", () => assert.equal(pageCount(9, 3), 3));
test("a last page that is not full still counts", () => assert.equal(pageCount(10, 3), 4));
test("one item needs one page", () => assert.equal(pageCount(1, 5), 1));
test("no items need no pages", () => assert.equal(pageCount(0, 5), 0));
