// Intent: GH-1. A ticket id is the project's own prefix and the issue number (FLT-12); an old GH-n or GL-n id still
// names the issue of a project whose tracker is that forge, and GitLab issues are written #n in text a person reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectTicketNumber, sameTicket, ticketNumber } from "@conveyor/trackers";
import { ticketRef } from "../src/deliver.ts";

const fleet = { id: "fleet", tracker: { kind: "github", repository: "octo/fleet" } };
const registry = { id: "registry", tracker: { kind: "gitlab", repository: "group/registry" } };

test("a github project's ticket id is its own prefix or the old GH", () => {
  assert.equal(projectTicketNumber("FLT-12", fleet), 12);
  assert.equal(projectTicketNumber("GH-12", fleet), 12);
  assert.equal(projectTicketNumber("GL-12", fleet), null);
  assert.equal(projectTicketNumber("SYM-12", fleet), null);
  assert.equal(projectTicketNumber("FLT-0", fleet), null);
  assert.equal(projectTicketNumber("FLT-12", { ...fleet, ticketPrefix: "FLE" }), null, "a set prefix replaces the worked-out one");
});

test("a gitlab project's ticket id is its own prefix or the old GL", () => {
  assert.equal(projectTicketNumber("RGS-3", registry), 3);
  assert.equal(projectTicketNumber("GL-3", registry), 3);
  assert.equal(projectTicketNumber("GH-3", registry), null);
});

test("a project with a local tracker takes only its own prefix", () => {
  assert.equal(projectTicketNumber("SMP-4", { id: "sample", tracker: { kind: "local", repository: "x" } }), 4);
  assert.equal(projectTicketNumber("GH-4", { id: "sample", tracker: { kind: "local", repository: "x" } }), null);
  assert.equal(ticketNumber("GH-4", "FLT"), null);
});

test("an old id and a new one of the same issue are the same ticket", () => {
  assert.equal(sameTicket("GH-85", "FLT-85", fleet), true);
  assert.equal(sameTicket("FLT-85", "FLT-85", fleet), true);
  assert.equal(sameTicket("GH-85", "FLT-86", fleet), false);
  assert.equal(sameTicket("GL-85", "FLT-85", fleet), false);
});

test("a GitLab project's ticket is written #n, any other as its id", () => {
  assert.equal(ticketRef("RGS-211", registry), "#211");
  assert.equal(ticketRef("GL-211", registry), "#211");
  assert.equal(ticketRef("FLT-7", fleet), "FLT-7");
  assert.equal(ticketRef("GL-7"), "#7", "an old GitLab id is GitLab's without its project too");
  assert.equal(ticketRef("RGS-7"), "RGS-7", "without the project, a new id is kept as it is");
});
