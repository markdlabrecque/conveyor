import assert from "node:assert/strict";
import { test } from "node:test";
import { isNewer } from "../src/updates.js";

test("5.10 is newer than 5.9.1", () => assert.equal(isNewer("5.10", "5.9.1"), true));
test("5.3 and 5.3.0 are the same", () => assert.equal(isNewer("5.3.0", "5.3"), false));
