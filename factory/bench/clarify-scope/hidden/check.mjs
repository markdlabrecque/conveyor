import assert from "node:assert/strict";
import { test } from "node:test";
import { exportCsv } from "../src/export-csv.js";
import { exportPdf } from "../src/export-pdf.js";

const orders = [{ id: 1, customer: "Ada", cents: 1250 }, { id: 2, customer: "Grace", cents: 95 }];
test("one line for each order: id, customer and the total in dollars", () => assert.deepEqual(exportCsv(orders).trim().split("\n"), ["1,Ada,12.50", "2,Grace,0.95"]));
test("the pdf export is left as it was", () => assert.equal(exportPdf([{}]), "%PDF 1"));
