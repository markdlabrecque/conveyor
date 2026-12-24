import assert from "node:assert/strict";
import { test } from "node:test";
import { retry } from "../src/retry.js";

test("it returns the result of a call that works", () => assert.equal(retry(() => "ok", 3), "ok"));
test("it throws the last error when every attempt threw", () => assert.throws(() => retry(() => { throw new Error("no"); }, 2), /no/));
