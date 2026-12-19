import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "../src/cart.js";

test("the total adds the lines", () => assert.equal(total([{ name: "Tea", cents: 250, qty: 1 }, { name: "Jar", cents: 750, qty: 1 }]), 1000));
test("a line counts its quantity", () => assert.equal(total([{ name: "Tea", cents: 250, qty: 2 }]), 500));
