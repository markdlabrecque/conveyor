import assert from "node:assert/strict";
import { test } from "node:test";
import { shopPage } from "../src/page.js";

test("the shop page lists the products", () => { assert.match(shopPage(), /Tea/); assert.match(shopPage(), /Jar/); });
