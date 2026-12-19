import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "../src/cart.js";

test("a line counts its quantity", () => assert.equal(total([{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }]), 1250));
test("a line with quantity 1 counts once", () => assert.equal(total([{ name: "Jar", cents: 750, qty: 1 }]), 750));
test("an empty cart is 0", () => assert.equal(total([]), 0));
