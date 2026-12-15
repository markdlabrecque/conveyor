import assert from "node:assert/strict";
import { test } from "node:test";
import { exportOrders } from "../src/export-orders.js";
import { exportUsers } from "../src/export-users.js";

test("a user's date is ISO 8601", () => assert.equal(exportUsers([{ name: "Ada", joined: new Date("2026-03-04T10:00:00Z") }]), "Ada,2026-03-04"));
test("late in the evening UTC stays that UTC day", () => assert.equal(exportUsers([{ name: "Bo", joined: new Date("2026-03-04T23:30:00Z") }]), "Bo,2026-03-04"));
test("orders are unchanged", () => assert.equal(exportOrders([{ id: 1, placed: new Date("2026-03-04T10:00:00Z") }]), "1,2026-03-04"));
