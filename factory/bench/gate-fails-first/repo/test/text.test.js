import assert from "node:assert/strict";
import { test } from "node:test";
import { capitalize } from "../src/text.js";

test("capitalize raises the first letter", () => assert.equal(capitalize("river"), "River"));
