import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceLine } from "../src/invoice.js";
import { receiptTotal } from "../src/receipt.js";

test("an invoice line", () => assert.equal(invoiceLine({ name: "Tea", cents: 350 }), "Tea  $3.50"));
test("a receipt total", () => assert.equal(receiptTotal([{ cents: 100 }, { cents: 250 }]), "Total  $3.50"));
