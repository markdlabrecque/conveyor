import assert from "node:assert/strict";
import { test } from "node:test";
import { Stack } from "../src/stack.js";

test("peek is the last pushed", () => {
  const s = new Stack();
  s.push(1);
  s.push(2);
  assert.equal(s.peek(), 2);
  assert.equal(s.size, 2);
});
test("peek of an empty stack", () => assert.equal(new Stack().peek(), undefined));
