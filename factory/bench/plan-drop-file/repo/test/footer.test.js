import assert from "node:assert/strict";
import { test } from "node:test";
import { footer } from "../src/footer.js";

test("the footer names the shop", () => assert.match(footer(), /Corner Shop/));
