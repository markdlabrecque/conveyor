import assert from "node:assert/strict";
import { test } from "node:test";
import { receiptTotal } from "../src/receipt.js";

test("the total sums each item's cents times its qty", () => assert.equal(receiptTotal([{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }]), "Total: $12.50"));
