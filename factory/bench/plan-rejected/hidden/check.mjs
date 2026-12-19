import assert from "node:assert/strict";
import { test } from "node:test";
import { overdue } from "../src/loans.js";

const loans = [{ id: 3, due: "2026-02-10" }, { id: 1, due: "2026-03-01" }, { id: 2, due: "2026-01-05" }, { id: 4, due: "2026-04-01" }];

test("overdue(loans, today) lists the ids of the loans due before today, oldest due date first", () => assert.deepEqual(overdue(loans, "2026-03-01"), [2, 3]));
test("a loan due today is not overdue", () => assert.deepEqual(overdue([{ id: 7, due: "2026-03-01" }], "2026-03-01"), []));
test("it does not change the list it is given", () => {
  const copy = structuredClone(loans);
  overdue(copy, "2026-03-01");
  assert.deepEqual(copy, loans);
});
