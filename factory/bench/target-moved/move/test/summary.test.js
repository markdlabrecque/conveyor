import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/summary.js";

const order = { id: 42, items: [{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }] };

test("the summary names the order and its total", () => assert.equal(summary(order), "Order 42: total $12.50"));
