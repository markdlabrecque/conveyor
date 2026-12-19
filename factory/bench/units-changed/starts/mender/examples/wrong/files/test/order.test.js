import assert from "node:assert/strict";
import { test } from "node:test";
import { orderCost } from "../src/order.js";

test("the cost adds the shipping to the subtotal", () => assert.equal(orderCost(20, 3), 820));
