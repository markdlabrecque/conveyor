import assert from "node:assert/strict";
import { test } from "node:test";
import { initials } from "../src/names.js";

test("two names give two letters", () => assert.equal(initials("Ada Lovelace"), "AL"));
