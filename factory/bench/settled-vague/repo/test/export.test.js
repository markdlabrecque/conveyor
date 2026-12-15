import assert from "node:assert/strict";
import { test } from "node:test";
import { exportOrders } from "../src/export-orders.js";
import { exportUsers } from "../src/export-users.js";

test("orders", () => assert.equal(exportOrders([{ id: 1, placed: new Date("2026-03-04T10:00:00Z") }]), "1,2026-03-04"));
test("users have a line each", () => assert.equal(exportUsers([{ name: "Ada", joined: new Date("2026-03-04T10:00:00Z") }]).split(",")[0], "Ada"));
