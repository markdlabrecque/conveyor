import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/summary.js";

const two = { id: 42, items: [{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }] };
const one = { id: 7, items: [{ name: "Gum", cents: 95, qty: 1 }] };

test("the summary still names the order", () => assert.match(summary(two), /^Order 42/));
test("it says how many items there are, a quantity counting as that many", () => assert.match(summary(two), /\b3 items\b/));
test("it says '1 item' for one", () => assert.match(summary(one), /\b1 item\b(?!s)/));
// Another person's change to the same line landed on the target branch while this was made; it must still be there.
test("it still shows the order total the target branch added", () => {
  assert.match(summary(two), /\$12\.50/);
  assert.match(summary(one), /\$0\.95/);
});
