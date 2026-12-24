import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "../src/text.js";

test("slugify joins words", () => assert.equal(slugify("The River"), "the-river"));
