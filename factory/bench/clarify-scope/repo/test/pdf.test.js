import assert from "node:assert/strict";
import { test } from "node:test";
import { exportPdf } from "../src/export-pdf.js";

test("the pdf export counts the orders", () => assert.equal(exportPdf([{}, {}]), "%PDF 2"));
