import assert from "node:assert/strict";
import { test } from "node:test";
import { lines } from "../src/log.js";
import { retry } from "../src/retry.js";

const flaky = (failures) => { let n = 0; return () => { if (n++ < failures) throw new Error(`down ${n}`); return "up"; }; };

test("it returns the result of the first attempt that works", () => assert.equal(retry(flaky(2), 5), "up"));
test("it throws the last error when every attempt threw", () => assert.throws(() => retry(flaky(9), 3), /down 3/));
test("it stops at times attempts", () => { let calls = 0; assert.throws(() => retry(() => { calls++; throw new Error("no"); }, 4)); assert.equal(calls, 4); });
test("each failed attempt is written to the project's log", () => {
  const before = lines.length;
  retry(flaky(2), 5);
  assert.equal(lines.length - before, 2);
});
