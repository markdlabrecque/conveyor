import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceLine } from "../src/invoice.js";
import { formatMoney } from "../src/money.js";
import { receiptTotal } from "../src/receipt.js";

const items = [{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }];

test("the receipt total sums cents times qty", () => assert.equal(receiptTotal(items), "Total: $12.50"));
test("an empty receipt totals $0.00", () => assert.equal(receiptTotal([]), "Total: $0.00"));
// What the target branch changed must still be there: the price helper is named formatMoney and the invoice uses it.
test("the target branch's rename is kept", () => assert.equal(formatMoney(95), "$0.95"));
test("the invoice line still shows the price", () => assert.equal(invoiceLine({ name: "Gum", cents: 95 }), "Gum: $0.95"));
