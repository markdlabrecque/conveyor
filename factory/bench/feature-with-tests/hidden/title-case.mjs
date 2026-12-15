import assert from "node:assert/strict";
import { test } from "node:test";
import { titleCase } from "../src/text.js";

test("every word", () => assert.equal(titleCase("the quiet river"), "The Quiet River"));
test("extra spaces collapse", () => assert.equal(titleCase("  the   quiet river "), "The Quiet River"));
test("an empty title", () => assert.equal(titleCase(""), ""));
test("the rest of each word is lower-cased", () => assert.equal(titleCase("hELLO wORLD"), "Hello World"));
