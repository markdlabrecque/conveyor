import assert from "node:assert/strict";
import { test } from "node:test";
import { shipping } from "../src/shipping.js";

test("up to a kilo costs 400 cents", () => assert.equal(shipping(1), 400));
test("each further kilo costs 200 cents more", () => assert.equal(shipping(3), 800));
