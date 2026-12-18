// Intent: GH-2 - "a new 'Plans' tab, shown only when plans are pending approval";
// "If the user is not in pageApprovers, nothing to approve: tab must stay hidden".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { pendingPlans, plansTab } from "../page/now.js";

const ticket = (ticket: string, since: number, approve?: { plan: string; allows: string[] }) =>
  ({ project: "pilot", ticket, title: ticket, state: "plan", station: 1, since, runId: `r-${ticket}`, ...(approve ? { approve } : {}) });

test("with no tickets the Plans tab is hidden", () => {
  assert.deepEqual(plansTab([]), { hidden: true, text: "Plans" });
});

test("plans the visitor may not approve leave the tab hidden", () => {
  assert.deepEqual(plansTab([ticket("GH-1", 1), ticket("GH-2", 2)]), { hidden: true, text: "Plans" });
});

test("plans the visitor may approve show the tab with their count, the longest wait first", () => {
  const tickets = [ticket("GH-3", 30, { plan: "c", allows: [] }), ticket("GH-4", 10), ticket("GH-5", 20, { plan: "e", allows: ["LICENSE"] })];
  assert.deepEqual(plansTab(tickets), { hidden: false, text: "Plans (2)" });
  assert.deepEqual(pendingPlans(tickets).map((t: { ticket: string }) => t.ticket), ["GH-5", "GH-3"]);
});

test("the page starts with the Plans tab hidden", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(html, /<a href="#\/plans" id="nav-plans" hidden>Plans<\/a>/);
});
