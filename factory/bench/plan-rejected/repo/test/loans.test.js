import assert from "node:assert/strict";
import { test } from "node:test";
import { dueOn } from "../src/loans.js";

test("dueOn is the due date", () => assert.equal(dueOn({ id: 1, due: "2026-03-01" }), "2026-03-01"));
