import assert from "node:assert/strict";
import { test } from "node:test";
import { lines, log } from "../src/log.js";

test("a message is kept", () => {
  const before = lines.length;
  log("hello");
  assert.equal(lines.length, before + 1);
});
