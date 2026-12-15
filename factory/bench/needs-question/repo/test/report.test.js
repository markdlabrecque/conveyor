import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "../src/report.js";

test("one line per order", () => assert.equal(report([{ id: 1, total: 5 }, { id: 2, total: 7 }]), "1: 5\n2: 7"));
