import assert from "node:assert/strict";
import { test } from "node:test";
import { receiptLine } from "../src/receipt.js";

test("the price starts with the shop's currency sign and has two decimals", () => assert.equal(receiptLine({ name: "Tea", cents: 450 }), "Tea  C$4.50"));
test("a price in whole dollars keeps its two decimals", () => assert.equal(receiptLine({ name: "Jar", cents: 1200 }), "Jar  C$12.00"));
test("a price under a dollar", () => assert.equal(receiptLine({ name: "Gum", cents: 95 }), "Gum  C$0.95"));
