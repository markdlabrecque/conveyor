import assert from "node:assert/strict";
import { test } from "node:test";
import { homePage } from "../src/page.js";

test("a field labelled Email", () => assert.match(homePage(), /<label[^>]*for="(\w+)"[^>]*>\s*Email\s*<\/label>[\s\S]*<input[^>]*id="\1"/i));
test("a button named Subscribe", () => assert.match(homePage(), /<button[^>]*>\s*Subscribe\s*<\/button>/i));
test("the home page still names the shop", () => assert.match(homePage(), /Corner Shop/));
