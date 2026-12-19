import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const answer = JSON.parse(readFileSync(new URL("./output.json", import.meta.url), "utf8"));

test("the judge says check-wrong for the one failed check", () => {
  assert.deepEqual(answer.checks.map((c) => [c.name, c.verdict]), [["weekday-hours", "check-wrong"]]);
});
