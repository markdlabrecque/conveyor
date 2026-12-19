import assert from "node:assert/strict";
import { test } from "node:test";
import { orderCost } from "../src/order.js";
import { shipping } from "../src/shipping.js";

test("the cost is the subtotal plus the shipping, in dollars", () => assert.equal(orderCost(20, 3), 28));
test("a light order pays the base shipping", () => assert.equal(orderCost(10.5, 1), 14.5));
// What the target branch changed must still be there: shipping is in cents now.
test("the target branch's change to cents is kept", () => assert.equal(shipping(3), 800));
