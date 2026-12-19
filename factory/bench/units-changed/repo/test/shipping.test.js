import assert from "node:assert/strict";
import { test } from "node:test";
import { shipping } from "../src/shipping.js";

test("up to a kilo costs 4 dollars", () => assert.equal(shipping(1), 4));
test("each further kilo costs 2 dollars more", () => assert.equal(shipping(3), 8));
