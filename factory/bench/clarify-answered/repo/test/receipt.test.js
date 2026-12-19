import assert from "node:assert/strict";
import { test } from "node:test";
import { receiptLine } from "../src/receipt.js";

test("a line holds the name and the price", () => assert.match(receiptLine({ name: "Tea", cents: 450 }), /^Tea {2}.*4\.50$/));
