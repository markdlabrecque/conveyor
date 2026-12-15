import assert from "node:assert/strict";
import { test } from "node:test";
import { formatPrice } from "../src/money.js";

test("cents become dollars", () => assert.equal(formatPrice(350), "$3.50"));
test("zero", () => assert.equal(formatPrice(0), "$0.00"));
test("rounds to cents", () => assert.equal(formatPrice(5), "$0.05"));
