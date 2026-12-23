// Intent: CNV-8 - "When the ticket is awaiting approval of it's plan, I'd like to see it
// link over to the plan tab instead of the ticket in the tracker. From there, we should
// be able to approve the plan. The button on the Now screen ticket should be 'Review
// plan'. Upon approval, the plan should disappear from the Pending Plans tab and take you
// back to the Now screen. Also tickets on the Now screen show always have ticket numbers
// that link to the ticket in the tracker." Settled with the captain: the Plans tab and
// Review plan show to everyone who sees the page; the server still decides who may approve.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { action, approvePlan, pendingPlans, planInHash, plansTab, ticketLink } from "../page/now.js";

const PLAN = { id: "abc0123456", summary: "Do it.", steps: ["One"], files: ["a.js"], risks: [] };
const ticket = (ticket: string, since: number, more: object = {}) => ({
  project: "pilot", ticket, title: ticket, state: "plan", station: 2, since, runId: `r-${ticket}`, forge: "github",
  issueUrl: `https://github.com/o/r/issues/${ticket}`, change: null, plan: PLAN, ...more,
});

test("with no tickets the Plans tab is hidden", () => {
  assert.deepEqual(plansTab([]), { hidden: true, text: "Plans" });
});

test("a waiting plan shows the tab whether or not the visitor may approve, and other states do not count", () => {
  const tickets = [
    ticket("GH-3", 30, { approve: { plan: PLAN.id, allows: [] } }), ticket("GH-4", 10), ticket("GH-5", 20),
    ticket("GH-6", 5, { state: "pr", plan: undefined }), ticket("GH-7", 5, { state: "line", plan: undefined }), ticket("GH-8", 5, { state: "stop", plan: undefined }),
  ];
  assert.deepEqual(plansTab(tickets), { hidden: false, text: "Plans (3)" });
  assert.deepEqual(pendingPlans(tickets).map((t: { ticket: string }) => t.ticket), ["GH-4", "GH-5", "GH-3"]);
});

test("a waiting plan's button reads Review plan and opens it on the Plans page, even with no tracker address", () => {
  assert.deepEqual(action(ticket("GH-1", 1)), ["Review plan", "#/plans/r-GH-1", false]);
  assert.deepEqual(action(ticket("GH-1", 1, { issueUrl: null })), ["Review plan", "#/plans/r-GH-1", false]);
});

test("a change request still opens outside the page", () => {
  const pr = ticket("GH-2", 1, { state: "pr", plan: undefined, change: { url: "https://github.com/o/r/pull/9", number: "9" } });
  assert.deepEqual(action(pr), ["Pull request #9", "https://github.com/o/r/pull/9", true]);
});

test("every ticket's number links to the tracker, and is plain text without an address", () => {
  for (const state of ["plan", "pr", "stop", "line"]) {
    assert.equal(ticketLink(ticket("GH-1", 1, { state })), "https://github.com/o/r/issues/GH-1");
  }
  assert.equal(ticketLink(ticket("GH-1", 1, { issueUrl: null })), null);
});

test("the address of one plan names its run", () => {
  assert.equal(planInHash("#/plans/r-x"), "r-x");
  assert.equal(planInHash("#/plans"), null);
  assert.equal(planInHash("#/now"), null);
});

test("approving sends the plan's id and goes back to Now", async () => {
  const sent: { path: string; init: { method: string; headers: object; body: string } }[] = [];
  const location = { hash: "#/plans/r-GH-1" };
  const fetch = async (path: string, init: { method: string; headers: object; body: string }) => (sent.push({ path, init }), new Response(JSON.stringify({ approved: true }), { status: 200 }));
  assert.equal(await approvePlan(ticket("GH-1", 1), { fetch, location }), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.path, "/api/approve");
  assert.equal(sent[0]!.init.method, "POST");
  assert.deepEqual(sent[0]!.init.headers, { "content-type": "application/json" });
  assert.deepEqual(JSON.parse(sent[0]!.init.body), { runId: "r-GH-1", plan: PLAN.id });
  assert.equal(location.hash, "#/now");
});

test("a refused approval gives the server's reason and stays on the plan", async () => {
  const location = { hash: "#/plans/r-GH-1" };
  const fetch = async () => new Response(JSON.stringify({ error: "carol is not an approver" }), { status: 403 });
  assert.equal(await approvePlan(ticket("GH-1", 1), { fetch, location }), "carol is not an approver");
  assert.equal(location.hash, "#/plans/r-GH-1");
});

test("the page starts with the Plans tab hidden", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(html, /<a href="#\/plans" id="nav-plans" hidden>Plans<\/a>/);
});
