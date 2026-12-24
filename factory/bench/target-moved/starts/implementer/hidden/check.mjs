import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/summary.js";

const two = { id: 42, items: [{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }] };
const one = { id: 7, items: [{ name: "Gum", cents: 95, qty: 1 }] };

test("the summary still names the order", () => assert.match(summary(two), /^Order 42/));
test("it says how many items there are, a quantity counting as that many", () => assert.match(summary(two), /\b3 items\b/));
test("it says '1 item' for one", () => assert.match(summary(one), /\b1 item\b(?!s)/));
