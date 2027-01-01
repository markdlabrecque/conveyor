// Intent: GH-1. The Now page finds a ticket's forge from its project's tracker, so an id with the project's own prefix
// (SHP-12) links to its issue; a run whose project files were cleaned keeps only an old GH-n or GL-n id's forge.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "@conveyor/kernel";
import { issueLink, tracked } from "../src/now.ts";

const project = (id: string, tracker: Project["tracker"]) => ({ type: "project", id, repo: ".", tracker, environment: "e", gates: [], workflow: "w" }) as Project;
const shipyard = project("shipyard", { kind: "github", repository: "octo/shipyard" });
const ledger = project("ledger", { kind: "gitlab", repository: "group/ledger" });

test("a github project's ticket links to its issue", () => {
  const source = tracked("SHP-12", shipyard);
  assert.deepEqual(source, { forge: "github", number: "12", repository: "octo/shipyard" });
  assert.equal(issueLink(source, "https://gitlab.example"), "https://github.com/octo/shipyard/issues/12");
  assert.equal(tracked("GH-12", shipyard)?.number, "12", "an old id of the project still links");
});

test("a gitlab project's ticket is gitlab's", () => {
  const source = tracked("LDG-5", ledger);
  assert.equal(source?.forge, "gitlab");
  assert.equal(issueLink(source, "https://gitlab.example/"), "https://gitlab.example/group/ledger/-/issues/5");
});

// Intent: CNV-129. A site project's ticket is an issue of its shared ticket repository.
test("a gitlab project with a ticket repository links to that repository's issue", () => {
  const site = project("site", { kind: "gitlab", repository: "sites/alpha", ticketRepository: "team/retainers" });
  assert.equal(issueLink(tracked("ST-5", site), "https://gitlab.example"), "https://gitlab.example/team/retainers/-/issues/5");
});

test("without its project only an old id gives a forge, and a local tracker gives none", () => {
  assert.deepEqual(tracked("GH-9", null), { forge: "github", number: "9", repository: null });
  assert.equal(tracked("GL-9", null)?.forge, "gitlab");
  assert.equal(tracked("SHP-12", null), null);
  assert.equal(tracked("SMP-12", project("sample", { kind: "local", repository: "sample.git" })), null);
  assert.equal(tracked("LHT-12", shipyard), null, "another project's prefix is not this one's");
});
