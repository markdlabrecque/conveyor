import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "../src/parse.js";
import { splitLine } from "../src/split.js";

test("a value may hold equals signs", () => assert.deepEqual(parse("url=http://x/?a=b"), { url: "http://x/?a=b" }));
test("split keeps the rest of the line", () => assert.deepEqual(splitLine("k=a=b=c"), ["k", "a=b=c"]));
test("plain lines still parse", () => assert.deepEqual(parse("a=1\nb=2"), { a: "1", b: "2" }));
