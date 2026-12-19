import assert from "node:assert/strict";
import { test } from "node:test";
import { contactPage, homePage } from "../src/page.js";

test("the contact page says how to reach the shop", () => assert.match(contactPage(), /12 Mill Road/));
test("the home page names the shop", () => assert.match(homePage(), /Corner Shop/));
