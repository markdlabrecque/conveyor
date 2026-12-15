import assert from "node:assert/strict";
import { test } from "node:test";
import { itemCount } from "../src/cart.js";
import { shipping } from "../src/shipping.js";
import { summary } from "../src/summary.js";

// A cart form sends quantities as text.
const lines = [{ qty: "2", cents: 300 }, { qty: "1", cents: 450 }];

test("text quantities are counted, not joined", () => assert.equal(itemCount(lines), 3));
test("shipping follows the real count", () => assert.equal(shipping(lines), 900));
test("the summary is right", () => assert.deepEqual(summary(lines), { items: 3, label: "3 items", total: 1950 }));
test("one text quantity of 1 reads as one item", () => assert.equal(summary([{ qty: "1", cents: 100 }]).label, "1 item"));
test("number quantities still work", () => assert.equal(itemCount([{ qty: 2, cents: 1 }, { qty: 1, cents: 1 }]), 3));
