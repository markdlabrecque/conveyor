import assert from "node:assert/strict";
import { test } from "node:test";
import { itemCount, subtotal } from "../src/cart.js";
import { shipping } from "../src/shipping.js";
import { summary } from "../src/summary.js";

const lines = [{ qty: 2, cents: 300 }, { qty: 1, cents: 450 }];

test("counts items", () => assert.equal(itemCount(lines), 3));
test("adds up the goods", () => assert.equal(subtotal(lines), 1050));
test("shipping", () => assert.equal(shipping(lines), 900));
test("an empty cart ships free", () => assert.equal(shipping([]), 0));
test("summary", () => assert.deepEqual(summary(lines), { items: 3, label: "3 items", total: 1950 }));
