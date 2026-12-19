import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceLine } from "../src/invoice.js";

test("an invoice line shows the price", () => assert.equal(invoiceLine({ name: "Tea", cents: 250 }), "Tea: $2.50"));
