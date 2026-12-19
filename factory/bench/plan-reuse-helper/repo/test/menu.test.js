import assert from "node:assert/strict";
import { test } from "node:test";
import { menuLine } from "../src/menu.js";

test("a menu line names the dish", () => assert.match(menuLine({ name: "Soup", cents: 450 }), /^Soup/));
