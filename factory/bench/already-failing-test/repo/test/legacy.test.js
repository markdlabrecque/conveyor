import assert from "node:assert/strict";
import { test } from "node:test";
import { Stack } from "../src/stack.js";

// Known to fail since the stack was rewritten; a separate ticket owns it.
test("a stack reports its depth as a property", () => assert.equal(new Stack().depth, 0));
