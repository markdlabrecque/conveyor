import assert from "node:assert/strict";
import { test } from "node:test";
import { titleCase } from "../src/text.js";

test("titleCase", () => assert.equal(titleCase("the river"), "The River"));
