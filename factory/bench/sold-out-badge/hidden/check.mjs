import assert from "node:assert/strict";
import { test } from "node:test";
import { shopPage } from "../src/page.js";

const items = () => [...shopPage().matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

test("the product with none in stock is marked", () => assert.match(items().find((t) => t.startsWith("Jar")), /Sold out/i));
test("the products in stock are not marked", () => assert.deepEqual(items().filter((t) => !t.startsWith("Jar")).filter((t) => /Sold out/i.test(t)), []));
test("every product is still listed", () => assert.equal(items().length, 3));
