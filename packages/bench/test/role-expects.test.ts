// Intent: a planning start's expectations are data, and a right plan is not failed for wording the start did not ask for
// (review of the one-role harness: a plan may name the rejected function, and a ticket asking for tests names no test file).
import assert from "node:assert/strict";
import { test } from "node:test";
import { missed } from "../src/role/expects.ts";

const plan = (over: object) => ({ summary: "s", steps: [], files: [], risks: [], needs_input: false, ...over });

test("a plan that says it uses overdue instead of the rejected findOverdue passes; one that adds findOverdue fails", () => {
  const expects = { asks: false, files: ["src/loans.js"], says: ["overdue(loans, today)"] };
  assert.deepEqual(missed(plan({ files: ["src/loans.js"], summary: "Add overdue(loans, today), not findOverdue as before." }), expects), []);
  assert.deepEqual(missed(plan({ files: ["src/loans.js"], summary: "Add findOverdue(loans, today)." }), expects), [`the answer never says "overdue(loans, today)"`]);
});

test("a phrase that starts a line of the plan is still said", () => {
  const expects = { asks: false, says: ["overdue(loans, today)", "C$"] };
  assert.deepEqual(missed(plan({ summary: "Add the function.\noverdue(loans, today) returns ids.\nC$4.50 is shown." }), expects), []);
});

test("a folder entry is met by any file under it, and by none outside it", () => {
  const expects = { asks: false, files: ["src/text.js", "test/"] };
  assert.deepEqual(missed(plan({ files: ["src/text.js", "test/title-case.test.js"] }), expects), []);
  assert.deepEqual(missed(plan({ files: ["src/text.js", "contest/x.js"] }), expects), ["the answer does not list test/"]);
});

test("a plan that asks fails a start that expects none, and one that does not ask fails a start that expects a question", () => {
  assert.equal(missed(plan({ needs_input: true, question: "Which one?" }), { asks: false }).length, 1);
  assert.equal(missed(plan({ needs_input: true, question: "Which one?" }), { asks: true }).length, 0);
  assert.equal(missed(plan({}), { asks: true }).length, 1);
});
