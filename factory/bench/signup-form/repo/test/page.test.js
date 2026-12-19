import assert from "node:assert/strict";
import { test } from "node:test";
import { homePage } from "../src/page.js";

test("the home page names the shop", () => assert.match(homePage(), /Corner Shop/));
