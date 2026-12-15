import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "../src/parse.js";

test("lines become keys", () => assert.deepEqual(parse("a=1\nb=2\n"), { a: "1", b: "2" }));
test("blank lines are skipped", () => assert.deepEqual(parse("a=1\n\nb=2"), { a: "1", b: "2" }));
