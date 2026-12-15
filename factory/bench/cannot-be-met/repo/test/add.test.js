import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "../src/add.js";

test("two and two make four", () => assert.equal(add(2, 2), 4));
