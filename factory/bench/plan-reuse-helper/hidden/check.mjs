import assert from "node:assert/strict";
import { test } from "node:test";
import { menuLine } from "../src/menu.js";

test("a price shows in whole dollars, halves up", () => assert.equal(menuLine({ name: "Soup", cents: 450 }), "Soup $5"));
test("a price under half rounds down", () => assert.equal(menuLine({ name: "Roll", cents: 120 }), "Roll $1"));
