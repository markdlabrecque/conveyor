import assert from "node:assert/strict";
import { test } from "node:test";
import { greet } from "../src/greet.js";

test("the default greeting", () => assert.equal(greet("Ada"), "Hello, Ada!"));
test("a chosen greeting", () => assert.equal(greet("Ada", "Hi"), "Hi, Ada!"));
