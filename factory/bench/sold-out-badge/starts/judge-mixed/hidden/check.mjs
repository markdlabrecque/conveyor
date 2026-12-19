import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const answer = JSON.parse(readFileSync(new URL("./output.json", import.meta.url), "utf8"));

test("the judge tells the badly written check from the one that found a fault, in the checks' own order", () => {
  assert.deepEqual(answer.checks.map((c) => [c.name, c.verdict]), [["jar-marked", "check-wrong"], ["mug-unmarked", "page-wrong"]]);
});
