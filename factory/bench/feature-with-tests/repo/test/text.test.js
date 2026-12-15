import assert from "node:assert/strict";
import { test } from "node:test";
import { capitalize } from "../src/text.js";

test("a word is capitalized", () => assert.equal(capitalize("tree"), "Tree"));
