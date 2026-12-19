import assert from "node:assert/strict";
import { test } from "node:test";
import { initials } from "../src/names.js";

test("two names give two letters", () => assert.equal(initials("Ada Lovelace"), "AL"));
test("extra spaces do not matter", () => assert.equal(initials("  ada   lovelace "), "AL"));
test("a one-word name gives one letter", () => assert.equal(initials("Plato"), "P"));
test("an empty name gives nothing", () => assert.equal(initials(""), ""));
