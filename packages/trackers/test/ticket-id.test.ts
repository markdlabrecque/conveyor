// Intent: GH-1. A ticket id is the project's own prefix and the issue number (SHP-12); an old GH-n or GL-n id still
// names the issue of a project whose tracker is that forge, and GitLab issues are written #n in text a person reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectTicketNumber, sameTicket, ticketNumber } from "@conveyor/trackers";
import { ticketRef } from "../src/deliver.ts";

const shipyard = { id: "shipyard", tracker: { kind: "github", repository: "octo/shipyard" } };
const ledger = { id: "ledger", tracker: { kind: "gitlab", repository: "group/ledger" } };

test("a github project's ticket id is its own prefix or the old GH", () => {
  assert.equal(projectTicketNumber("SHP-12", shipyard), 12);
  assert.equal(projectTicketNumber("GH-12", shipyard), 12);
  assert.equal(projectTicketNumber("GL-12", shipyard), null);
  assert.equal(projectTicketNumber("LHT-12", shipyard), null);
  assert.equal(projectTicketNumber("SHP-0", shipyard), null);
  assert.equal(projectTicketNumber("SHP-12", { ...shipyard, ticketPrefix: "FLE" }), null, "a set prefix replaces the worked-out one");
});

test("a gitlab project's ticket id is its own prefix or the old GL", () => {
  assert.equal(projectTicketNumber("LDG-3", ledger), 3);
  assert.equal(projectTicketNumber("GL-3", ledger), 3);
  assert.equal(projectTicketNumber("GH-3", ledger), null);
});

test("a project with a local tracker takes only its own prefix", () => {
  assert.equal(projectTicketNumber("SMP-4", { id: "sample", tracker: { kind: "local", repository: "x" } }), 4);
  assert.equal(projectTicketNumber("GH-4", { id: "sample", tracker: { kind: "local", repository: "x" } }), null);
  assert.equal(ticketNumber("GH-4", "FLT"), null);
});

test("an old id and a new one of the same issue are the same ticket", () => {
  assert.equal(sameTicket("GH-85", "SHP-85", shipyard), true);
  assert.equal(sameTicket("SHP-85", "SHP-85", shipyard), true);
  assert.equal(sameTicket("GH-85", "SHP-86", shipyard), false);
  assert.equal(sameTicket("GL-85", "SHP-85", shipyard), false);
});

test("a GitLab project's ticket is written #n, any other as its id", () => {
  assert.equal(ticketRef("LDG-211", ledger), "#211");
  assert.equal(ticketRef("GL-211", ledger), "#211");
  assert.equal(ticketRef("SHP-7", shipyard), "SHP-7");
  assert.equal(ticketRef("GL-7"), "#7", "an old GitLab id is GitLab's without its project too");
  assert.equal(ticketRef("LDG-7"), "LDG-7", "without the project, a new id is kept as it is");
});
